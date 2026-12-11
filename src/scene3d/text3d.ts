// 3D text: the outlines of an installed font, filled and pushed out to a depth (with an optional rounded edge),
// as an ordinary editable mesh. The text object keeps its settings, so the text can be changed until it is edited
// as a mesh.
import * as THREE from "three";
// @ts-expect-error: three ships opentype.js without type declarations
import opentype from "three/examples/jsm/libs/opentype.module.js";
import { faceBytes, findFace } from "../fonts";
import { t } from "../i18n";
import { toast } from "../ui";
import { fromTriangles, mergeByDistance, type MeshData } from "./mesh";
import type { Obj3, TextData } from "./model";
import { changed, E, nextRev } from "./state";

interface OtCmd {
  type: "M" | "L" | "Q" | "C" | "Z";
  x: number;
  y: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
interface OtFont {
  getPath(s: string, x: number, y: number, size: number, opt?: object): { commands: OtCmd[] };
  getAdvanceWidth(s: string, size: number, opt?: object): number;
  ascender: number;
  descender: number;
  unitsPerEm: number;
}

const fonts = new Map<string, Promise<OtFont>>();
/** Fonts given as bytes (tests, fonts shipped with a project), by family. */
const extra = new Map<string, ArrayBuffer>();
export function registerFont(family: string, bytes: ArrayBuffer) {
  extra.set(family.toLowerCase(), bytes);
  for (const k of [...fonts.keys()]) if (k.startsWith(family.toLowerCase() + "|")) fonts.delete(k);
}

async function fontBytes(family: string, style: string): Promise<ArrayBuffer> {
  const own = extra.get(family.toLowerCase());
  if (own) return own;
  const f = (await findFace(family, style)) ?? (await findFace("Arial", style));
  if (!f) throw new Error(`font ${family}`);
  return await faceBytes(f);
}

/** An installed font, parsed (cached per family and style). */
export function loadFont(family: string, style = "Regular"): Promise<OtFont> {
  const k = `${family.toLowerCase()}|${style.toLowerCase()}`;
  let p = fonts.get(k);
  if (!p) {
    p = fontBytes(family, style).then((b) => opentype.parse(b) as OtFont);
    p.catch(() => fonts.delete(k));
    fonts.set(k, p);
  }
  return p;
}

/** The font's outlines for the text as closed point loops (y up, in metres). */
function contours(font: OtFont, d: TextData): THREE.Vector2[][] {
  const lines = d.s.split("\n");
  const out: THREE.Vector2[][] = [];
  const opt = { kerning: true, letterSpacing: d.spacing };
  const lineH = d.size * d.line * ((font.ascender - font.descender) / font.unitsPerEm);
  const steps = Math.max(1, Math.round(d.res));
  lines.forEach((ln, li) => {
    const w = font.getAdvanceWidth(ln, d.size, opt);
    const x0 = d.align === "center" ? -w / 2 : d.align === "right" ? -w : 0;
    const path = font.getPath(ln, x0, li * lineH, d.size, opt);
    let cur: THREE.Vector2[] = [];
    let px = 0,
      py = 0;
    const close = () => {
      if (cur.length > 2) {
        const a = cur[0],
          b = cur[cur.length - 1];
        if (a.distanceTo(b) < 1e-7) cur.pop();
        if (cur.length > 2) out.push(cur);
      }
      cur = [];
    };
    // opentype's y runs down
    const P = (x: number, y: number) => new THREE.Vector2(x, -y);
    for (const c of path.commands) {
      if (c.type === "M") {
        close();
        cur.push(P(c.x, c.y));
      } else if (c.type === "L") cur.push(P(c.x, c.y));
      else if (c.type === "Q")
        for (let i = 1; i <= steps; i++) {
          const t = i / steps,
            u = 1 - t;
          cur.push(P(u * u * px + 2 * u * t * c.x1 + t * t * c.x, u * u * py + 2 * u * t * c.y1 + t * t * c.y));
        }
      else if (c.type === "C")
        for (let i = 1; i <= steps; i++) {
          const t = i / steps,
            u = 1 - t;
          cur.push(
            P(u * u * u * px + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * c.x, u * u * u * py + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * c.y),
          );
        }
      else if (c.type === "Z") close();
      if (c.type !== "Z") (px = c.x), (py = c.y);
    }
    close();
  });
  return out;
}

function inside(p: THREE.Vector2, poly: THREE.Vector2[]): boolean {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i],
      b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) r = !r;
  }
  return r;
}

/** Outer shapes with their holes: a loop inside an odd number of others is a hole (works for any winding). */
function shapes(loops: THREE.Vector2[][]): THREE.Shape[] {
  const area = loops.map((l) => Math.abs(THREE.ShapeUtils.area(l)));
  const depth = loops.map((l, i) => loops.reduce((n, o, j) => n + (j !== i && area[j] > area[i] && inside(l[0], o) ? 1 : 0), 0));
  const solids = new Map<number, THREE.Shape>();
  loops.forEach((l, i) => {
    if (depth[i] % 2 === 0) {
      const pts = THREE.ShapeUtils.isClockWise(l) ? [...l].reverse() : l;
      solids.set(i, new THREE.Shape(pts));
    }
  });
  loops.forEach((l, i) => {
    if (depth[i] % 2 === 0) return;
    // the smallest solid around it
    let best = -1;
    for (const [j] of solids) if (area[j] > area[i] && inside(l[0], loops[j]) && (best < 0 || area[j] < area[best])) best = j;
    if (best < 0) return;
    const pts = THREE.ShapeUtils.isClockWise(l) ? l : [...l].reverse();
    solids.get(best)!.holes.push(new THREE.Path(pts));
  });
  return [...solids.values()];
}

/** Builds the text's mesh (centred on its first line's baseline; Y up, facing +Z). */
export async function textMesh(d: TextData): Promise<MeshData> {
  const font = await loadFont(d.font, d.style);
  const sh = shapes(contours(font, d));
  if (!sh.length) return { v: [], f: [] };
  const geo =
    d.depth > 0 || d.bevel > 0
      ? new THREE.ExtrudeGeometry(sh, {
          depth: Math.max(0, d.depth),
          bevelEnabled: d.bevel > 0,
          bevelThickness: d.bevel,
          bevelSize: d.bevel * 0.7,
          bevelOffset: 0,
          bevelSegments: 3,
          curveSegments: 1,
        })
      : new THREE.ShapeGeometry(sh, 1);
  // centre the depth on the baseline plane
  geo.translate(0, 0, -Math.max(0, d.depth) / 2);
  const pos = geo.getAttribute("position").array;
  const uv = geo.getAttribute("uv")?.array ?? null;
  const m = fromTriangles(pos, geo.index ? geo.index.array : null, uv);
  geo.dispose();
  mergeByDistance(m, 1e-6);
  return m;
}

export const defaultText = (font = "Arial"): TextData => ({ s: "Text", font, size: 1, depth: 0.2, bevel: 0.02, res: 6, align: "center", spacing: 0, line: 1.2 });

let seq = 0;
/** Makes a text object's mesh again from its settings (the latest call wins when several overlap). */
export async function rebuildText(o: Obj3) {
  if (!o.text) return;
  const n = ++seq;
  try {
    const m = await textMesh(o.text);
    if (n !== seq) return;
    // the scene may have been replaced (undo, open) while the font loaded
    const cur = E.s.objs.find((x) => x.id === o.id);
    if (!cur?.text) return;
    cur.mesh = m;
    cur.rev = nextRev();
    E.dirty = true;
    changed("scene", "panels");
  } catch {
    toast(t("m3.fontFail", { font: o.text.font }), "error");
  }
}
