// Texture channels and layers. Painting on a model can go into its colour, roughness, metalness or height; each
// channel is either one picture (the material's map, painted directly) or a stack of layers (each a see-through
// picture with its own opacity and blend), put together into the material's map after every stroke. Height is grey
// (0.5 flat) and becomes the normal map (laid over the normal map the material had before).
import { t } from "../i18n";
import { primeTexture, srcUrl, texture } from "./build";
import { newId, type LayerBlend, type MatData, type TexChannel, type TexLayer } from "./model";

export const CHANNELS: TexChannel[] = ["color", "rough", "metal", "height"];
export const BLENDS: LayerBlend[] = ["source-over", "multiply", "screen", "overlay", "soft-light", "darken", "lighten", "lighter"];

/** The material field holding a channel's picture. */
export const slotOf = (ch: TexChannel) => (ch === "color" ? "map" : ch === "rough" ? "roughMap" : ch === "metal" ? "metalMap" : "heightMap") as "map" | "roughMap" | "metalMap" | "heightMap";
/** The three.js material slot that shows a channel. */
export const liveSlotOf = (ch: TexChannel) => (ch === "color" ? "map" : ch === "rough" ? "roughnessMap" : ch === "metal" ? "metalnessMap" : "normalMap") as "map" | "roughnessMap" | "metalnessMap" | "normalMap";
/** Data channels hold numbers, not colours: no sRGB curve. */
export const isData = (ch: TexChannel) => ch !== "color";

const grey = (v: number) => {
  const b = Math.round(Math.max(0, Math.min(1, v)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${b}${b}${b}`;
};
export const greyOf = grey;

/** A channel's flat value as a colour: what it is without a picture. */
export function flatOf(md: MatData, ch: TexChannel): string {
  if (ch === "color") return md.color;
  if (ch === "rough") return grey(md.rough);
  if (ch === "metal") return grey(md.metal);
  return "#808080";
}

/** What shows under every layer of a channel (its layers then make all of it). */
const underOf = (ch: TexChannel) => (ch === "color" ? "#ffffff" : ch === "rough" ? "#ffffff" : ch === "metal" ? "#000000" : "#808080");

/**
 * Once a channel has a picture its plain value multiplies it: it is set so the picture shows as painted (colour and
 * roughness to white/1, metalness to 1).
 */
export function neutralise(md: MatData, ch: TexChannel) {
  if (ch === "color") md.color = "#ffffff";
  else if (ch === "rough") md.rough = 1;
  else if (ch === "metal") md.metal = 1;
}

// ------------------------------------------------------------ pictures

const pics = new Map<string, HTMLImageElement | HTMLCanvasElement>();
const loadingPics = new Map<string, Set<() => void>>();

/** A picture by its source, drawn at once when it is loaded (null while loading; `onLoad` when it is in). */
export function pic(src: string, onLoad?: () => void): HTMLImageElement | HTMLCanvasElement | null {
  const p = pics.get(src);
  if (p) return p;
  const tex = texture(src, false).image as (HTMLImageElement & HTMLCanvasElement) | undefined;
  if (tex && (tex.naturalWidth || tex.width)) {
    pics.set(src, tex);
    return tex;
  }
  let w = loadingPics.get(src);
  if (!w) {
    w = new Set();
    loadingPics.set(src, w);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      pics.set(src, img);
      const cbs = loadingPics.get(src);
      loadingPics.delete(src);
      cbs?.forEach((f) => f());
    };
    img.onerror = () => loadingPics.delete(src);
    img.src = srcUrl(src);
  }
  if (onLoad) w.add(onLoad);
  return null;
}
export const primePic = (src: string, c: HTMLCanvasElement) => pics.set(src, c);

/** Whether every picture a material's layers (and maps) need is loaded; starts loading the others. */
export function layersReady(md: MatData, onLoad?: () => void): boolean {
  let ok = true;
  for (const l of md.layers ?? []) if (l.src && !pic(l.src, onLoad)) ok = false;
  for (const s of [md.map, md.roughMap, md.metalMap, md.heightMap, md.normalBase]) if (s && !pic(s, onLoad)) ok = false;
  return ok;
}

const canvas = (w: number, h: number, fill?: string) => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  if (fill) {
    const g = c.getContext("2d")!;
    g.fillStyle = fill;
    g.fillRect(0, 0, w, h);
  }
  return c;
};

/** The size a material's pictures have (its first picture's, or `fallback`). */
export function texSize(md: MatData, fallback = 2048): [number, number] {
  for (const s of [md.map, md.roughMap, md.metalMap, md.heightMap, ...(md.layers ?? []).map((l) => l.src)]) {
    const p = s ? pic(s) : null;
    if (p) return [(p as HTMLImageElement).naturalWidth || p.width, (p as HTMLImageElement).naturalHeight || p.height];
  }
  return [fallback, fallback];
}

/** A channel's picture now (its map, or its flat value when it has none). */
export function channelPicture(md: MatData, ch: TexChannel, size?: [number, number]): HTMLCanvasElement | null {
  const [w, h] = size ?? texSize(md);
  const src = md[slotOf(ch)];
  if (!src) return canvas(w, h, flatOf(md, ch));
  const p = pic(src);
  if (!p) return null;
  const c = canvas(w, h);
  c.getContext("2d")!.drawImage(p, 0, 0, w, h);
  return c;
}

/** A layer's picture (empty when nothing is painted on it yet). */
export function layerPicture(l: TexLayer, w: number, h: number): HTMLCanvasElement | null {
  const c = canvas(w, h);
  if (!l.src) return c;
  const p = pic(l.src);
  if (!p) return null;
  c.getContext("2d")!.drawImage(p, 0, 0, w, h);
  return c;
}

export const layersOf = (md: MatData, ch: TexChannel) => (md.layers ?? []).filter((l) => l.ch === ch);

/** The layers of a channel put together: `from`…`to` (indices into the channel's own list), over its base colour. */
export function stack(md: MatData, ch: TexChannel, w: number, h: number, from = 0, to = Infinity, base = true): HTMLCanvasElement | null {
  const c = canvas(w, h, base ? underOf(ch) : undefined);
  const g = c.getContext("2d")!;
  const ls = layersOf(md, ch);
  for (let i = from; i < Math.min(ls.length, to); i++) {
    const l = ls[i];
    if (!l.show || !l.src) continue;
    const p = pic(l.src);
    if (!p) return null;
    g.globalAlpha = l.opacity;
    g.globalCompositeOperation = l.blend;
    g.drawImage(p, 0, 0, w, h);
  }
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  return c;
}

const urlOf = (c: HTMLCanvasElement, linear: boolean) => {
  const u = c.toDataURL("image/png");
  primeTexture(u, c, linear);
  primePic(u, c);
  return u;
};

/**
 * Makes a channel's map from its layers again (and the normal map from the height). False while a picture is
 * still loading.
 */
export function rebuild(md: MatData, ch: TexChannel): boolean {
  const ls = layersOf(md, ch);
  if (ls.length) {
    const [w, h] = texSize(md);
    const c = stack(md, ch, w, h);
    if (!c) return false;
    md[slotOf(ch)] = urlOf(c, isData(ch));
  }
  if (ch === "height") return rebuildNormal(md);
  return true;
}

/** The normal map from the painted height (over the material's own normal map from before). */
export function rebuildNormal(md: MatData): boolean {
  if (!md.heightMap) {
    md.normalMap = md.normalBase;
    return true;
  }
  const hp = pic(md.heightMap);
  const bp = md.normalBase ? pic(md.normalBase) : null;
  if (!hp || (md.normalBase && !bp)) return false;
  const w = (hp as HTMLImageElement).naturalWidth || hp.width,
    h = (hp as HTMLImageElement).naturalHeight || hp.height;
  md.normalMap = urlOf(heightToNormal(hp, bp, md.bump ?? 1, w, h), true);
  return true;
}

/**
 * A tangent-space normal map (OpenGL: green up) from a height picture (grey, 0.5 flat): steeper where the height
 * changes faster. `base` (another normal map) is laid under it.
 */
export function heightToNormal(hp: CanvasImageSource, base: CanvasImageSource | null, strength: number, w: number, h: number): HTMLCanvasElement {
  const read = (p: CanvasImageSource) => {
    const c = canvas(w, h);
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(p, 0, 0, w, h);
    return g.getImageData(0, 0, w, h).data;
  };
  const hd = read(hp);
  const bd = base ? read(base) : null;
  const out = canvas(w, h);
  const g = out.getContext("2d")!;
  const img = g.createImageData(w, h);
  const d = img.data;
  const k = strength * 8 * (Math.max(w, h) / 1024);
  const H = (x: number, y: number) => hd[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // the slope along u (right) and v (up: the picture's rows go down)
      const du = (H(x + 1, y) - H(x - 1, y)) / 2,
        dv = (H(x, y - 1) - H(x, y + 1)) / 2;
      let nx = -du * k,
        ny = -dv * k,
        nz = 1;
      const i = (y * w + x) * 4;
      if (bd) {
        // laid over the base normal (its tilt and this one's added)
        nx += bd[i] / 127.5 - 1;
        ny += bd[i + 1] / 127.5 - 1;
        nz = Math.max(0.05, bd[i + 2] / 127.5 - 1);
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      d[i] = (nx / l) * 127.5 + 127.5;
      d[i + 1] = (ny / l) * 127.5 + 127.5;
      d[i + 2] = (nz / l) * 127.5 + 127.5;
      d[i + 3] = 255;
    }
  g.putImageData(img, 0, 0);
  return out;
}

// ------------------------------------------------------------ the layer stack

const names: Record<TexChannel, string> = { color: "m3.tl.chColor", rough: "m3.tl.chRough", metal: "m3.tl.chMetal", height: "m3.tl.chHeight" };
export const channelName = (ch: TexChannel) => t(names[ch] as "m3.tl.chColor");

/**
 * Adds a layer to a channel (above the active one). A channel getting its first layer keeps what it had as a "Base"
 * layer under it. Returns the new layer (null while pictures load).
 */
export function addLayer(md: MatData, ch: TexChannel): TexLayer | null {
  if (!layersReady(md)) return null;
  md.layers ??= [];
  if (!layersOf(md, ch).length) {
    // what the channel had: its map, or its flat value
    const [w, h] = texSize(md);
    const c = channelPicture(md, ch, [w, h]);
    if (!c) return null;
    const baseL: TexLayer = { id: newId(), name: t("m3.tl.base"), ch, src: urlOf(c, isData(ch)), opacity: 1, blend: "source-over", show: true };
    md.layers.push(baseL);
    if (ch === "height" && md.normalMap && !md.heightMap) md.normalBase = md.normalMap;
    neutralise(md, ch);
  }
  const l: TexLayer = { id: newId(), name: `${t("m3.tl.layer")} ${layersOf(md, ch).length}`, ch, opacity: 1, blend: "source-over", show: true };
  // above the active layer when it is in this channel, else on top
  const act = md.layers.findIndex((x) => x.id === md.layer && x.ch === ch);
  if (act >= 0) md.layers.splice(act + 1, 0, l);
  else md.layers.push(l);
  md.layer = l.id;
  return l;
}

export function removeLayer(md: MatData, id: string) {
  const l = md.layers?.find((x) => x.id === id);
  if (!l) return;
  md.layers = md.layers!.filter((x) => x !== l);
  if (md.layer === id) md.layer = layersOf(md, l.ch).pop()?.id;
  if (!layersOf(md, l.ch).length) {
    // no layers left: the channel back to its flat value (or the height to none)
    delete md[slotOf(l.ch)];
    if (l.ch === "height") md.normalMap = md.normalBase;
  } else rebuild(md, l.ch);
}

/** Moves a layer up (+1) or down (−1) within its channel. */
export function moveLayer(md: MatData, id: string, dir: 1 | -1) {
  const ls = md.layers ?? [];
  const i = ls.findIndex((x) => x.id === id);
  if (i < 0) return;
  let j = i + dir;
  while (j >= 0 && j < ls.length && ls[j].ch !== ls[i].ch) j += dir;
  if (j < 0 || j >= ls.length) return;
  [ls[i], ls[j]] = [ls[j], ls[i]];
  rebuild(md, ls[j].ch);
}

/** Puts a layer into the one under it. */
export function mergeDown(md: MatData, id: string): boolean {
  const l = md.layers?.find((x) => x.id === id);
  if (!l) return false;
  const ls = layersOf(md, l.ch);
  const i = ls.indexOf(l);
  if (i <= 0) return false;
  const under = ls[i - 1];
  const [w, h] = texSize(md);
  const a = layerPicture(under, w, h),
    b = layerPicture(l, w, h);
  if (!a || !b) return false;
  const g = a.getContext("2d")!;
  // the lower layer's own opacity is baked in, the upper one's blend and opacity applied
  if (under.opacity < 1) {
    const c = canvas(w, h);
    const cg = c.getContext("2d")!;
    cg.globalAlpha = under.opacity;
    cg.drawImage(a, 0, 0);
    g.clearRect(0, 0, w, h);
    g.drawImage(c, 0, 0);
  }
  if (l.show) {
    g.globalAlpha = l.opacity;
    g.globalCompositeOperation = l.blend;
    g.drawImage(b, 0, 0);
  }
  under.src = urlOf(a, isData(l.ch));
  under.opacity = 1;
  md.layers = md.layers!.filter((x) => x !== l);
  md.layer = under.id;
  return rebuild(md, l.ch);
}

/** The layer painted on in a channel: the active one when it is in the channel, else its top one (none: the map). */
export function paintLayer(md: MatData, ch: TexChannel): TexLayer | null {
  const ls = layersOf(md, ch);
  return ls.find((l) => l.id === md.layer) ?? ls[ls.length - 1] ?? null;
}

/** What a stroke on a channel paints into and what it shows over and under it. */
export interface PaintTarget {
  ch: TexChannel;
  /** the picture painted into (a layer's, or the channel's map) */
  base: HTMLCanvasElement;
  /** for a layer: the channel's other layers put together under and over it, and its opacity */
  below: HTMLCanvasElement | null;
  above: HTMLCanvasElement | null;
  opacity: number;
  layer: TexLayer | null;
  /** height: the normal map it is laid over, and its strength */
  normalBase: HTMLCanvasElement | null;
  bump: number;
}

/** The target of a stroke on `md`'s channel `ch` (null while pictures load). `newSize`: a new picture's size. */
export function paintTarget(md: MatData, ch: TexChannel, newSize = 2048): PaintTarget | null {
  if (!layersReady(md)) return null;
  const [w, h] = texSize(md, newSize);
  const l = paintLayer(md, ch);
  let normalBase: HTMLCanvasElement | null = null;
  if (ch === "height" && md.normalBase) {
    const p = pic(md.normalBase);
    if (!p) return null;
    normalBase = canvas(w, h);
    normalBase.getContext("2d")!.drawImage(p, 0, 0, w, h);
  }
  if (!l) {
    const base = channelPicture(md, ch, [w, h]);
    if (!base) return null;
    return { ch, base, below: null, above: null, opacity: 1, layer: null, normalBase, bump: md.bump ?? 1 };
  }
  const ls = layersOf(md, ch);
  const i = ls.indexOf(l);
  const base = layerPicture(l, w, h);
  const below = stack(md, ch, w, h, 0, i);
  const above = stack(md, ch, w, h, i + 1, Infinity, false);
  if (!base || !below || !above) return null;
  return { ch, base, below, above, opacity: l.show ? l.opacity : 0, layer: l, normalBase, bump: md.bump ?? 1 };
}

/** Takes a finished stroke's picture into the material: the layer's (then the channel is put together) or the map. */
export function takeStroke(md: MatData, tg: PaintTarget, c: HTMLCanvasElement) {
  if (tg.layer) {
    tg.layer.src = urlOf(c, isData(tg.ch));
    rebuild(md, tg.ch);
    return;
  }
  if (tg.ch === "height" && !md.heightMap && md.normalMap && !md.normalBase) md.normalBase = md.normalMap;
  if (!md[slotOf(tg.ch)]) neutralise(md, tg.ch);
  md[slotOf(tg.ch)] = urlOf(c, isData(tg.ch));
  if (tg.ch === "height") rebuildNormal(md);
}

/** A picture by its source, waiting for it to load (null when it cannot be read). */
export function loadPic(src: string): Promise<HTMLImageElement | HTMLCanvasElement | null> {
  const p = pic(src);
  if (p) return Promise.resolve(p);
  return new Promise((res) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      res(pic(src));
    };
    pic(src, fin);
    setTimeout(fin, 15000);
  });
}
