// A model's PBR texture set as separate pictures (base colour, roughness, metalness, normal, height, ambient
// occlusion, emission): what game engines and other 3D programs take beside a GLB / FBX / OBJ.
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../backend";
import { t } from "../i18n";
import { toast } from "../ui";
import type { MatData, Obj3, Scene3 } from "./model";
import { loadPic } from "./texlayers";

const safe = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "model";

export async function pbrPng(c: HTMLCanvasElement): Promise<Uint8Array> {
  const b = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
  if (!b) throw new Error("PNG");
  return new Uint8Array(await b.arrayBuffer());
}

/** One channel of a picture as grey (`ch`: 0 red, 1 green, 2 blue), times `k`. */
function greyOf(p: CanvasImageSource & { width: number; height: number }, ch: number, k: number): HTMLCanvasElement {
  const w = (p as HTMLImageElement).naturalWidth || p.width,
    h = (p as HTMLImageElement).naturalHeight || p.height;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(p, 0, 0, w, h);
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.min(255, d[i + ch] * k);
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

/** A picture as it is (or tinted by a colour other than white). */
function plain(p: CanvasImageSource & { width: number; height: number }, tint?: string): HTMLCanvasElement {
  const w = (p as HTMLImageElement).naturalWidth || p.width,
    h = (p as HTMLImageElement).naturalHeight || p.height;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.drawImage(p, 0, 0, w, h);
  if (tint && tint.toLowerCase() !== "#ffffff") {
    g.globalCompositeOperation = "multiply";
    g.fillStyle = tint;
    g.fillRect(0, 0, w, h);
  }
  return c;
}

/** The PBR pictures of a material, by their usual suffix (only the channels that have a picture). */
export async function pbrSet(md: MatData): Promise<[string, HTMLCanvasElement][]> {
  const out: [string, HTMLCanvasElement][] = [];
  const get = async (s: string | undefined) => (s ? await loadPic(s) : null);
  const base = await get(md.map);
  if (base) out.push(["basecolor", plain(base, md.color)]);
  const rough = await get(md.roughMap);
  if (rough) out.push(["roughness", greyOf(rough, 1, md.rough)]);
  const metal = await get(md.metalMap);
  if (metal) out.push(["metallic", greyOf(metal, 2, md.metal)]);
  const normal = await get(md.normalMap);
  if (normal) out.push(["normal", plain(normal)]);
  const height = await get(md.heightMap);
  if (height) out.push(["height", greyOf(height, 0, 1)]);
  const ao = await get(md.aoPic);
  if (ao) out.push(["ao", greyOf(ao, 0, 1)]);
  const em = await get(md.emitPic ?? (md.emitMap ? md.map : undefined));
  if (em) out.push(["emission", plain(em, md.emissive)]);
  return out;
}

/**
 * Writes the PBR pictures of the meshes (all, or `only`) beside `base` (a path without extension): base_Object_basecolor.png…
 * Returns how many files were written.
 */
export async function writePbr(s: Scene3, only: Set<string> | null, base: string): Promise<number> {
  let n = 0;
  const meshes = s.objs.filter((o): o is Obj3 & { mat: MatData } => o.kind === "mesh" && !!o.mat && (!only || only.has(o.id)));
  const many = meshes.length > 1;
  for (const o of meshes) {
    for (const [suffix, c] of await pbrSet(o.mat)) {
      await api.writeBinary(`${base}${many ? `_${safe(o.name)}` : ""}_${suffix}.png`, await pbrPng(c));
      n++;
    }
  }
  return n;
}

/** Texture ▾ → Export PBR maps: one object's pictures into a folder. */
export async function exportPbrDialog(o: Obj3) {
  if (!o.mat) return;
  const dir = await open({ directory: true, multiple: false });
  if (typeof dir !== "string") return;
  try {
    const set = await pbrSet(o.mat);
    if (!set.length) return toast(t("m3.pbr.none"), "error");
    for (const [suffix, c] of set) await api.writeBinary(`${dir}\${safe(o.name)}_${suffix}.png`, await pbrPng(c));
    toast(t("m3.pbr.done", { n: set.length }));
  } catch (e) {
    toast(String(e), "error");
  }
}
