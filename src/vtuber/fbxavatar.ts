// FBX avatars (an MMD model brought through Blender, a Mixamo character…): the file's skeleton and morphs as they are,
// and its pictures. Such files often name no pictures (the textures sit in a folder beside them, cut loose on the way),
// so each material is given the picture that fits it: by the words in their names (hair/髪/ドリル, face/顔/目,
// body/服/手…) and by where the material's UVs fall on each picture (an atlas is painted only where its parts are).
// Materials get a flat, cel-shaded look, as such models are drawn.
import { Color, DoubleSide, LoadingManager, Mesh, MeshToonMaterial, Object3D, RepeatWrapping, SRGBColorSpace, Texture, type BufferGeometry, type Material } from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";

/** A picture beside the model: its file name and a URL that loads it. */
export interface Pic {
  name: string;
  url: string;
}

/** The FBX file's scene (pictures it names load through `manager`). */
export function fbxScene(bytes: ArrayBuffer, manager?: LoadingManager): Object3D {
  return withoutEmptyMorphs(withoutLamps(new FBXLoader(manager).parse(bytes, "")));
}

/**
 * `root` with each mesh's morphs that move nothing taken off. Blender splits a model by material and gives every piece
 * all of the model's shape keys (hair and shoes carry the mouth's 60 too), and the graphics card goes through each of
 * them for every point, every frame.
 */
export function withoutEmptyMorphs(root: Object3D): Object3D {
  root.traverse((o) => {
    const m = o as Mesh;
    const g = m.isMesh ? m.geometry : null;
    const pos = g?.morphAttributes.position;
    if (!g || !pos?.length) return;
    const keep: number[] = [];
    pos.forEach((a, i) => {
      const arr = a.array;
      for (let k = 0; k < arr.length; k++) {
        if (Math.abs(arr[k]) > 1e-7) {
          keep.push(i);
          return;
        }
      }
    });
    if (keep.length === pos.length) return;
    const names = Object.entries(m.morphTargetDictionary ?? {}).sort((a, b) => a[1] - b[1]).map(([n]) => n);
    for (const key of Object.keys(g.morphAttributes)) {
      const list = g.morphAttributes[key];
      if (keep.length) g.morphAttributes[key] = keep.map((i) => list[i]).filter(Boolean);
      else delete g.morphAttributes[key];
    }
    if (keep.length) {
      m.morphTargetDictionary = Object.fromEntries(keep.map((i, j) => [names[i] ?? String(i), j]));
      m.morphTargetInfluences = keep.map(() => 0);
    } else {
      m.morphTargetDictionary = undefined;
      m.morphTargetInfluences = undefined;
    }
  });
  return root;
}

/** `root` without the lamps and cameras of the scene it was saved from (Blender's 1000 W point light burns a model white). */
export function withoutLamps(root: Object3D): Object3D {
  const extra: Object3D[] = [];
  root.traverse((o) => {
    if ((o as { isLight?: boolean }).isLight || (o as { isCamera?: boolean }).isCamera) extra.push(o);
  });
  for (const o of extra) o.removeFromParent();
  return root;
}

// ------------------------------------------------------------ which picture is whose

const GROUPS: Record<"hair" | "face" | "body", RegExp> = {
  hair: /hair|^hai$|drill|twin|tail|bang|fringe|ahoge|髪|ドリル|アホ毛|もみあげ|ツイン|テール/,
  face: /face|^fac$|head|eye|brow|lash|mouth|teeth|tooth|tongue|cheek|blush|目|瞳|眉|顔|頭|口|歯|舌|頬|まつ|睫/,
  body: /body|^bod$|skin|cloth|dress|shirt|skirt|hand|arm|leg|foot|feet|shoe|boot|sock|belt|neck|体|服|手|腕|足|脚|首|靴|帯|ニーソ|スカート|スパッツ|衣/,
};

/** Which part a name speaks of (its words, any of them), or null. */
export function groupOf(name: string): keyof typeof GROUPS | null {
  const n = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\.[a-z]{3,4}$/, "");
  // words, a number cut off its letters ("face2" → "face", "2")
  const words = n
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((w) => w.split(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u))
    .filter(Boolean);
  for (const g of ["hair", "face", "body"] as const) if (words.some((w) => GROUPS[g].test(w))) return g;
  return null;
}

/** A picture's pixels, small, for looking up where it is painted. */
interface Small {
  w: number;
  h: number;
  /** 1 where painted */
  on: Uint8Array;
}

const SMALL = 96;

function paintedOf(img: CanvasImageSource & { width: number; height: number }): Small {
  const c = document.createElement("canvas");
  c.width = c.height = SMALL;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, SMALL, SMALL);
  const d = g.getImageData(0, 0, SMALL, SMALL).data;
  let clear = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 128) clear++;
  // a picture with see-through gaps is painted where it is not see-through; else where it is not pure black
  const byAlpha = clear > (d.length / 4) * 0.03;
  const on = new Uint8Array(SMALL * SMALL);
  for (let i = 0; i < on.length; i++) on[i] = byAlpha ? (d[i * 4 + 3] >= 128 ? 1 : 0) : d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2] > 24 ? 1 : 0;
  return { w: SMALL, h: SMALL, on };
}

/** Up to `n` UV places of the triangles drawn with material `mi` of `geo` (all of them for a single material). */
function uvsOf(geo: BufferGeometry, mi: number | null, n = 400): [number, number][] {
  const uv = geo.getAttribute("uv");
  if (!uv) return [];
  const idx = geo.getIndex();
  const count = idx ? idx.count : uv.count;
  const ranges = mi === null || !geo.groups.length ? [{ start: 0, count }] : geo.groups.filter((g) => g.materialIndex === mi);
  const total = ranges.reduce((a, r) => a + Math.floor(r.count / 3), 0);
  if (!total) return [];
  const step = Math.max(1, Math.floor(total / n));
  const out: [number, number][] = [];
  let k = 0;
  for (const r of ranges) {
    for (let t = 0; t < Math.floor(r.count / 3); t++, k++) {
      if (k % step) continue;
      let u = 0,
        v = 0;
      for (let c = 0; c < 3; c++) {
        const i = r.start + t * 3 + c;
        const vi = idx ? idx.getX(i) : i;
        u += uv.getX(vi);
        v += uv.getY(vi);
      }
      out.push([u / 3, v / 3]);
    }
  }
  return out;
}

/** How much of `uvs` lands on painted parts of the picture (a texture's v runs up; a picture's rows down). */
function coverage(uvs: [number, number][], s: Small): number {
  if (!uvs.length) return 0;
  let hit = 0;
  for (const [u, v] of uvs) {
    const x = Math.floor((u - Math.floor(u)) * s.w),
      y = Math.floor((1 - (v - Math.floor(v))) * s.h);
    if (s.on[Math.min(s.h - 1, y) * s.w + Math.min(s.w - 1, x)]) hit++;
  }
  return hit / uvs.length;
}

/** The score of a picture for a material: where its UVs fall, and whether their names speak of the same part. */
export function fitScore(cover: number, matName: string, picName: string): number {
  const a = groupOf(matName),
    b = groupOf(picName);
  return cover + (a && b ? (a === b ? 0.6 : -0.5) : 0);
}

const loadImage = (url: string) =>
  new Promise<HTMLImageElement>((res, rej) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => res(img);
    img.onerror = () => rej(new Error(url));
    img.src = url;
  });

/** Pictures that are no colour map (normal, roughness… maps; by their names). */
const NOT_COLOR = /normal|nrm|_n$|rough|metal|spec|gloss|ao$|occlusion|height|disp|bump|mask|emiss|toon|sph|spa/i;

/** One material of a dressed model, and what it is drawn with. */
export interface DressPart {
  /** its name (without Blender's ".001") */
  name: string;
  mat: MeshToonMaterial;
  /** the picture the file itself names for it */
  own: Texture | null;
  /** the picture it was given by itself: an index in `Dress.pics`, -1 none, -2 its own */
  auto: number;
  /** its colour in the file, "#rrggbb" (the picture is multiplied by it, as in Blender and MMD: a recoloured model) */
  color0: string;
}

/** A model's materials, each with a picture (of those beside the model) and a colour that can be changed. */
export interface Dress {
  /** the colour pictures beside the model (names) */
  pics: string[];
  parts: DressPart[];
  /** picture `p` (an index in `pics`; -1 none, -2 the material's own) for part `i` */
  setPic(i: number, p: number): void;
  setColor(i: number, hex: string): void;
  picOf(i: number): number;
  colorOf(i: number): string;
  dispose(): void;
}

/** Changes made to a dress, by part name: a picture's name ("" none, "*" its own) and a colour. */
export type DressChoice = Record<string, { pic?: string; color?: string }>;

/** What of `d` differs from what it found by itself. */
export function choiceOf(d: Dress): DressChoice {
  const out: DressChoice = {};
  d.parts.forEach((pt, i) => {
    const p = d.picOf(i),
      c = d.colorOf(i);
    const e: { pic?: string; color?: string } = {};
    if (p !== pt.auto) e.pic = p === -1 ? "" : p === -2 ? "*" : d.pics[p];
    if (c !== pt.color0) e.color = c;
    if (e.pic !== undefined || e.color) out[pt.name] = e;
  });
  return out;
}

/** Puts `c` back on `d` (a picture no longer there is left as found). */
export function applyChoice(d: Dress, c: DressChoice) {
  d.parts.forEach((pt, i) => {
    const e = c[pt.name];
    if (!e) return;
    if (e.pic !== undefined) {
      const p = e.pic === "" ? -1 : e.pic === "*" ? (pt.own ? -2 : -1) : d.pics.indexOf(e.pic);
      if (p !== -1 || e.pic === "" || e.pic === "*") d.setPic(i, p);
    }
    if (e.color && /^#[0-9a-f]{6}$/i.test(e.color)) d.setColor(i, e.color);
  });
}

/**
 * Gives `root`'s materials a cel-shaded look, and pictures (of `pics`) to those that have none: the one that fits
 * each best. Each can be changed after, with the returned dress.
 */
export async function dressModel(root: Object3D, pics: Pic[]): Promise<Dress> {
  const colorPics = pics.filter((p) => !NOT_COLOR.test(p.name.replace(/\.[^.]+$/, "")));
  const loaded: { pic: Pic; img: HTMLImageElement; small: Small; tex: Texture | null }[] = [];
  for (const pic of colorPics) {
    try {
      const img = await loadImage(pic.url);
      loaded.push({ pic, img, small: paintedOf(img), tex: null });
    } catch {
      /* a picture that will not load is left out */
    }
  }
  const texOf = (p: number): Texture => {
    const l = loaded[p];
    if (!l.tex) {
      l.tex = new Texture(l.img);
      l.tex.colorSpace = SRGBColorSpace;
      // UVs past 0…1 (a model laid out over tiles, as the coverage reads them) take the picture again
      l.tex.wrapS = l.tex.wrapT = RepeatWrapping;
      l.tex.needsUpdate = true;
    }
    return l.tex;
  };
  // each material once, with the UVs of every mesh part drawn with it
  const mats = new Map<Material, { uvs: [number, number][]; names: string[] }>();
  const meshes: Mesh[] = [];
  root.traverse((o) => {
    const m = o as Mesh;
    if (!m.isMesh) return;
    meshes.push(m);
    const list = Array.isArray(m.material) ? m.material : [m.material];
    list.forEach((mt, i) => {
      const e = mats.get(mt) ?? mats.set(mt, { uvs: [], names: [] }).get(mt)!;
      e.uvs.push(...uvsOf(m.geometry, Array.isArray(m.material) ? i : null));
      e.names.push(m.name);
    });
  });
  const parts: DressPart[] = [];
  const pick: number[] = [];
  const swap = new Map<Material, Material>();
  for (const [mt, info] of mats) {
    const old = mt as Material & { map?: Texture | null; color?: Color; opacity?: number };
    const own = old.map ?? null;
    let auto = own ? -2 : -1;
    if (!own && loaded.length) {
      let bestScore = 0.45;
      loaded.forEach((l, p) => {
        const sc = fitScore(coverage(info.uvs, l.small), mt.name || info.names[0] || "", l.pic.name);
        if (sc > bestScore) (auto = p), (bestScore = sc);
      });
    }
    const toon = new MeshToonMaterial({
      name: mt.name,
      color: old.color?.clone() ?? new Color(1, 1, 1),
      side: DoubleSide,
      opacity: old.opacity ?? 1,
    });
    const part: DressPart = { name: (mt.name || info.names[0] || "?").replace(/\.\d{3}$/, ""), mat: toon, own, auto, color0: "#" + toon.color.getHexString() };
    parts.push(part);
    pick.push(auto);
    swap.set(mt, toon);
  }
  const setPic = (i: number, p: number) => {
    const pt = parts[i];
    const map = p >= 0 && p < loaded.length ? texOf(p) : p === -2 ? pt.own : null;
    pick[i] = map ? p : -1;
    pt.mat.map = map;
    // cut-out hair and lashes: drawn as solid where the picture is, nothing where it is not (no sorting trouble)
    pt.mat.alphaTest = map ? 0.5 : 0;
    pt.mat.transparent = !map && pt.mat.opacity < 1;
    pt.mat.needsUpdate = true;
  };
  parts.forEach((pt, i) => setPic(i, pt.auto));
  for (const m of meshes) {
    m.material = Array.isArray(m.material) ? m.material.map((x) => swap.get(x) ?? x) : (swap.get(m.material) ?? m.material);
  }
  for (const old of swap.keys()) old.dispose();
  return {
    pics: loaded.map((l) => l.pic.name),
    parts,
    setPic,
    setColor: (i, hex) => {
      parts[i].mat.color.set(hex);
    },
    picOf: (i) => pick[i],
    colorOf: (i) => "#" + parts[i].mat.color.getHexString(),
    dispose: () => {
      for (const l of loaded) l.tex?.dispose();
    },
  };
}
