// Installed fonts for the whole app. In the app the backend lists every face in the system and per-user font
// folders and hands over a face's file (src-tauri/src/fonts.rs); in a plain browser the Local Font Access API is
// used when it is allowed.
import { api, isTauri, type SysFont } from "./backend";

type LocalFont = { family: string; style: string; fullName: string; blob: () => Promise<Blob> };

let faces: Promise<SysFont[]> | null = null;
const blobs = new Map<string, LocalFont>();

const key = (family: string, style: string) => `${family.toLowerCase()}|${style.toLowerCase()}`;

async function browserFaces(): Promise<SysFont[]> {
  const q = (window as unknown as { queryLocalFonts?: () => Promise<LocalFont[]> }).queryLocalFonts;
  if (!q) return [];
  try {
    const list = await q();
    return list.map((f) => {
      blobs.set(key(f.family, f.style), f);
      const st = f.style.toLowerCase();
      return { family: f.family, style: f.style, path: "", index: 0, weight: /bold|black|heavy/.test(st) ? 700 : 400, italic: /italic|oblique/.test(st) };
    });
  } catch {
    return [];
  }
}

/** Every installed face (family, style), sorted by family. */
export function systemFaces(): Promise<SysFont[]> {
  faces ??= (isTauri() ? api.listFonts().catch(() => [] as SysFont[]) : browserFaces()).then((v) => (v.length ? v : browserFaces()));
  return faces;
}

/** The installed families, sorted. */
export async function fontFamilies(): Promise<string[]> {
  const seen = new Set<string>();
  for (const f of await systemFaces()) seen.add(f.family);
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** The styles a family comes in ("Regular", "Bold"...), lightest first. */
export async function fontStyles(family: string): Promise<string[]> {
  const fam = family.toLowerCase();
  return (await systemFaces()).filter((f) => f.family.toLowerCase() === fam).map((f) => f.style);
}

const REGULAR = /^(regular|normal|book|roman|medium)$/i;

/** The face closest to a family and style: the style itself, else the upright regular one, else the first. */
export async function findFace(family: string, style = "Regular"): Promise<SysFont | null> {
  const fam = family.toLowerCase();
  const list = (await systemFaces()).filter((f) => f.family.toLowerCase() === fam);
  return list.find((f) => f.style.toLowerCase() === style.toLowerCase()) ?? list.find((f) => REGULAR.test(f.style)) ?? list.find((f) => !f.italic) ?? list[0] ?? null;
}

/** The font file of a face, ready for a font parser. */
export async function faceBytes(f: SysFont): Promise<ArrayBuffer> {
  if (f.path && isTauri()) return await api.fontBytes(f.path, f.index);
  const b = blobs.get(key(f.family, f.style));
  if (!b) throw new Error(`font ${f.family}`);
  return await (await b.blob()).arrayBuffer();
}
