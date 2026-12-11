// Texture paint mode's own controls: which channel is painted (colour, roughness, metalness, height) and with what
// value, where the paint comes from (the brush, a stencil picture laid over the view, or the model itself with the
// clone brush), and the channel's layers (a small panel over the view).
import { open } from "@tauri-apps/plugin-dialog";
import { t, type I18nKey } from "../i18n";
import { paintBrush } from "../paint/editor";
import { h, icon, iconButton, scrub, showMenu, toast, type MenuItem } from "../ui";
import { srcUrl } from "./build";
import type { Obj3, TexChannel } from "./model";
import { changed, commit, E, snap } from "./state";
import { addLayer, BLENDS, channelName, CHANNELS, greyOf, layersOf, layersReady, mergeDown, moveLayer, paintTarget, rebuild, rebuildNormal, removeLayer, takeStroke } from "./texlayers";
import { flatStrokeBegin, flatStrokeEnd, texStrokeBegin, texStrokeEnd, type PaintSource, type TexBrush } from "./texpaint";
import type { Viewport } from "./view";

export interface Stencil {
  img: HTMLImageElement;
  name: string;
  /** its middle in the view's pixels, its width there, its turn (radians) and how strongly it shows */
  x: number;
  y: number;
  w: number;
  angle: number;
  show: number;
}

export const TX = {
  ch: "color" as TexChannel,
  /** the value painted on each data channel (0…1; height: 1 raises, 0 lowers) */
  val: { color: 1, rough: 0.8, metal: 1, height: 1 } as Record<TexChannel, number>,
  src: "brush" as "brush" | "stencil" | "clone",
  stencil: null as Stencil | null,
  /** the clone brush's source: a point in the view (pixels), set with Ctrl+click */
  cloneAt: null as [number, number] | null,
  /** in the UV editor: the source as UV */
  cloneUv: null as [number, number] | null,
  layersOpen: false,
};

/** The brush for the current channel and source. */
export function texBrush(): TexBrush {
  const pb = paintBrush();
  const color = TX.ch === "color" ? pb.color : greyOf(TX.val[TX.ch]);
  const color2 = TX.ch === "color" ? pb.color2 : greyOf(1 - TX.val[TX.ch]);
  return { brush: pb.brush, color, color2, source: { kind: "brush" } };
}

/** Starts a texture stroke in the view; false (with a message) when it cannot start. */
export function beginViewStroke(view: Viewport, o: Obj3, x: number, y: number, pressure: number): boolean {
  if (!o.mat) return false;
  const tg = paintTarget(o.mat, TX.ch);
  if (!tg) {
    toast(t("m3.tp.notReady"), "error");
    layersReady(o.mat, () => changed("scene"));
    return false;
  }
  const tb = texBrush();
  const r = view.size;
  let source: PaintSource = { kind: "brush" };
  if (TX.src === "stencil") {
    const st = TX.stencil;
    if (!st) return toast(t("m3.tl.noStencil"), "error"), false;
    source = { kind: "stencil", img: st.img, x: st.x, y: st.y, w: st.w, angle: st.angle };
  } else if (TX.src === "clone") {
    if (!TX.cloneAt) return toast(t("m3.tl.noClone"), "error"), false;
    source = { kind: "clone", dx: TX.cloneAt[0] - (x - r.left), dy: TX.cloneAt[1] - (y - r.top) };
  }
  tb.source = source;
  const ok = texStrokeBegin(view, o, x, y, pressure, tb, tg);
  if (!ok) toast(t("m3.tp.notReady"), "error");
  return ok;
}

/** Ends a view stroke: the paint into the layer or map. True when something was painted. */
export function endViewStroke(o: Obj3 | undefined, cancel = false): boolean {
  const res = texStrokeEnd(cancel);
  if (!res || !o?.mat) return false;
  takeStroke(o.mat, res.tg, res.c);
  return true;
}

/** Starts a stroke in the UV editor. */
export function beginFlatStroke(view: Viewport, o: Obj3, at: (x: number, y: number) => [number, number], x: number, y: number, pressure: number, uvPerPx: number, onDraw: () => void): boolean {
  if (!o.mat) return false;
  const tg = paintTarget(o.mat, TX.ch);
  if (!tg) {
    layersReady(o.mat, () => changed("scene"));
    return false;
  }
  if (TX.src === "stencil") toast(t("m3.tl.stencilView"));
  if (TX.src === "clone" && !TX.cloneUv) return toast(t("m3.tl.noClone"), "error"), false;
  return flatStrokeBegin(view, o, at, x, y, pressure, texBrush(), uvPerPx, onDraw, tg, TX.src === "clone" ? TX.cloneUv : null);
}
export function endFlatStroke(o: Obj3 | undefined, cancel = false): boolean {
  const res = flatStrokeEnd(cancel);
  if (!res || !o?.mat) return false;
  takeStroke(o.mat, res.tg, res.c);
  return true;
}

// ------------------------------------------------------------ the stencil

async function pickStencil(view: Viewport) {
  const p = await open({ multiple: false, filters: [{ name: t("m3.images"), extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }] });
  if (typeof p !== "string") return;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = srcUrl(p);
  try {
    await img.decode();
  } catch {
    return toast(t("m3.tex.loading"), "error");
  }
  const r = view.size;
  TX.stencil = { img, name: p.split(/[\\/]/).pop()!, x: r.w / 2, y: r.h / 2, w: Math.min(r.w, r.h) * 0.6, angle: 0, show: 0.5 };
  TX.src = "stencil";
  changed("head");
}

/** The stencil over the view (and the clone brush's source mark). */
export function drawTexOverlay(g: CanvasRenderingContext2D) {
  const st = TX.stencil;
  if (TX.src === "stencil" && st) {
    const hh = st.w * (st.img.naturalHeight / Math.max(1, st.img.naturalWidth));
    g.save();
    g.translate(st.x, st.y);
    g.rotate(st.angle);
    g.globalAlpha = st.show;
    g.drawImage(st.img, -st.w / 2, -hh / 2, st.w, hh);
    g.globalAlpha = 1;
    g.strokeStyle = "rgba(255,170,40,0.8)";
    g.setLineDash([5, 4]);
    g.strokeRect(-st.w / 2, -hh / 2, st.w, hh);
    g.setLineDash([]);
    g.restore();
  }
  if (TX.src === "clone" && TX.cloneAt) {
    const [x, y] = TX.cloneAt;
    g.strokeStyle = "#ff9a1f";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(x, y, 7, 0, Math.PI * 2);
    g.moveTo(x - 11, y);
    g.lineTo(x + 11, y);
    g.moveTo(x, y - 11);
    g.lineTo(x, y + 11);
    g.stroke();
  }
}

let stDrag: { x: number; y: number; st: Stencil; start: Stencil; mode: "move" | "size" | "turn" } | null = null;
/**
 * The right mouse button moves the stencil (Shift: sizes it, Ctrl: turns it); Ctrl+click with the clone brush sets
 * its source. True when the pointer was taken.
 */
export function texPointerDown(e: PointerEvent, view: Viewport): boolean {
  const r = view.size;
  if (TX.src === "clone" && e.button === 0 && (e.ctrlKey || e.metaKey)) {
    TX.cloneAt = [e.clientX - r.left, e.clientY - r.top];
    toast(t("m3.tl.cloneSet"));
    return true;
  }
  if (TX.src === "stencil" && TX.stencil && e.button === 2) {
    stDrag = { x: e.clientX, y: e.clientY, st: TX.stencil, start: { ...TX.stencil }, mode: e.shiftKey ? "size" : e.ctrlKey ? "turn" : "move" };
    return true;
  }
  return false;
}
export function texPointerMove(e: PointerEvent, view: Viewport): boolean {
  if (!stDrag) return false;
  const d = stDrag;
  const r = view.size;
  if (d.mode === "move") {
    d.st.x = d.start.x + e.clientX - d.x;
    d.st.y = d.start.y + e.clientY - d.y;
  } else if (d.mode === "size") {
    d.st.w = Math.max(16, d.start.w * Math.exp((e.clientX - d.x) / 200));
  } else {
    const a0 = Math.atan2(d.y - r.top - d.start.y, d.x - r.left - d.start.x),
      a1 = Math.atan2(e.clientY - r.top - d.start.y, e.clientX - r.left - d.start.x);
    d.st.angle = d.start.angle + a1 - a0;
  }
  return true;
}
export function texPointerUp(): boolean {
  if (!stDrag) return false;
  stDrag = null;
  return true;
}

/**
 * The whole stencil painted at once (the brush's opacity), as a stroke the size of the view: a picture projected
 * onto the model from the camera.
 */
export function projectStencil(view: Viewport, o: Obj3): boolean {
  const st = TX.stencil;
  if (!st || !o.mat) return false;
  const tg = paintTarget(o.mat, TX.ch);
  if (!tg) return toast(t("m3.tp.notReady"), "error"), false;
  const pb = paintBrush();
  // one huge hard dab over the stencil's middle
  const big = { ...pb.brush, tip: "round" as const, size: Math.hypot(view.size.w, view.size.h) * 2.2, hardness: 100, spacing: 1000, scatter: 0, count: 1, sizeJitter: 0, angleJitter: 0, opacityJitter: 0, airbrush: false, flow: 100, roundness: 100, texture: null, dualTip: null, blend: "source-over" as GlobalCompositeOperation };
  const tb: TexBrush = { brush: big, color: "#ffffff", color2: "#ffffff", source: { kind: "stencil", img: st.img, x: st.x, y: st.y, w: st.w, angle: st.angle } };
  const r = view.size;
  const b = snap();
  if (!texStrokeBegin(view, o, r.left + st.x, r.top + st.y, 1, tb, tg)) return false;
  const res = texStrokeEnd();
  if (!res) return false;
  takeStroke(o.mat, res.tg, res.c);
  commit(b, t("m3.tl.project"));
  changed("scene", "panels");
  return true;
}

// ------------------------------------------------------------ the bar

/** The channel, its value, the source and the layers button for the texture paint bar. */
export function texBarParts(view: Viewport, o: Obj3 | undefined, draw: () => void): HTMLElement[] {
  const ch = h("select", { class: "sel s3-bonesel", title: t("m3.tl.channelTip") }, ...CHANNELS.map((c) => h("option", { value: c, selected: c === TX.ch }, channelName(c)))) as HTMLSelectElement;
  ch.addEventListener("change", () => {
    TX.ch = ch.value as TexChannel;
    changed("head", "panels");
  });
  ch.addEventListener("keydown", (e) => e.stopPropagation());
  const parts: HTMLElement[] = [ch];
  if (TX.ch !== "color")
    parts.push(
      h(
        "label",
        { class: "s3-bset", title: t(TX.ch === "height" ? "m3.tl.valHeightTip" : "m3.tl.valTip") },
        h("span", { class: "s3-bl" }, t("m3.tl.value")),
        scrub({ value: TX.val[TX.ch], step: 0.01, decimals: 2, min: 0, max: 1, onInput: (v) => ((TX.val[TX.ch] = v), draw()), onEnd: () => changed("head") }),
      ),
    );
  if (TX.ch === "height" && o?.mat) {
    const md = o.mat;
    let before: ReturnType<typeof snap> | null = null;
    parts.push(
      h(
        "label",
        { class: "s3-bset", title: t("m3.tl.bumpTip") },
        h("span", { class: "s3-bl" }, t("m3.tl.bump")),
        scrub({
          value: md.bump ?? 1,
          step: 0.05,
          decimals: 2,
          min: 0,
          max: 20,
          onStart: () => (before = snap()),
          onInput: (v) => (md.bump = v),
          onEnd: () => {
            if (rebuildNormal(md) && before) commit(before, t("m3.tl.bump"));
            before = null;
            changed("scene", "head");
          },
        }),
      ),
    );
  }
  const seg = (k: typeof TX.src, label: I18nKey, tip: I18nKey) =>
    h("button", { class: `s3-segb${TX.src === k ? " on" : ""}`, title: t(tip), onclick: () => ((TX.src = k), changed("head"), draw()) }, t(label));
  parts.push(h("div", { class: "s3-seg" }, seg("brush", "m3.tl.srcBrush", "m3.tl.srcBrushTip"), seg("stencil", "m3.tl.srcStencil", "m3.tl.srcStencilTip"), seg("clone", "m3.tl.srcClone", "m3.tl.srcCloneTip")));
  if (TX.src === "stencil") {
    parts.push(h("button", { class: "s3-segb s3-xr", title: t("m3.tl.pickTip"), onclick: () => void pickStencil(view) }, TX.stencil ? TX.stencil.name.slice(0, 16) : t("m3.tl.pick")));
    if (TX.stencil) {
      const st = TX.stencil;
      parts.push(
        h("label", { class: "s3-bset" }, h("span", { class: "s3-bl" }, t("m3.tl.show")), scrub({ value: Math.round(st.show * 100), step: 1, decimals: 0, min: 0, max: 100, unit: "%", onInput: (v) => ((st.show = v / 100), draw()) })),
        h("button", { class: "s3-segb s3-xr", title: t("m3.tl.projectTip"), onclick: () => o && projectStencil(view, o) }, t("m3.tl.project")),
      );
    }
  }
  parts.push(h("button", { class: `s3-segb s3-xr${TX.layersOpen ? " on" : ""}`, title: t("m3.tl.layersTip"), onclick: () => ((TX.layersOpen = !TX.layersOpen), changed("head", "panels")) }, icon("layers", 13), h("span", { class: "lbl" }, t("m3.tl.layers"))));
  return parts;
}

// ------------------------------------------------------------ the layers panel

/** The channel's layers, top first: show, name, opacity, blend; add, merge, delete, order. */
export function layersPanel(o: Obj3 | undefined): HTMLElement | null {
  if (!TX.layersOpen || !o?.mat) return null;
  const md = o.mat;
  const ls = layersOf(md, TX.ch);
  const act = ls.find((l) => l.id === md.layer) ?? ls[ls.length - 1];
  const op = (label: string, f: () => boolean | void) => {
    if (!layersReady(md, () => changed("panels"))) return toast(t("m3.tp.notReady"), "error");
    const b = snap();
    if (f() === false) return;
    commit(b, label);
    changed("scene", "panels", "head");
  };
  const rows = ls
    .slice()
    .reverse()
    .map((l) => {
      const on = l === act;
      const blend = h("select", { class: "sel s3-lyrblend", title: t("m3.tl.blend") }, ...BLENDS.map((b) => h("option", { value: b, selected: b === l.blend }, t(`m3.tl.b.${b}` as I18nKey)))) as HTMLSelectElement;
      blend.addEventListener("change", () => op(t("m3.tl.blend"), () => ((l.blend = blend.value as typeof l.blend), rebuild(md, l.ch))));
      blend.addEventListener("keydown", (e) => e.stopPropagation());
      let before: ReturnType<typeof snap> | null = null;
      return h(
        "div",
        { class: `s3-lyrrow${on ? " on" : ""}`, onclick: () => ((md.layer = l.id), changed("panels")) },
        h("button", { class: "s3-lyreye", title: t("m3.tl.showTip"), onclick: (e: MouseEvent) => (e.stopPropagation(), op(t("m3.tl.showTip"), () => ((l.show = !l.show), rebuild(md, l.ch)))) }, icon(l.show ? "eye" : "eyeOff", 13)),
        h("span", { class: "s3-lyrname", title: l.name, ondblclick: () => void renameLayer(md, l) }, l.name),
        scrub({
          value: Math.round(l.opacity * 100),
          step: 1,
          decimals: 0,
          min: 0,
          max: 100,
          unit: "%",
          onStart: () => (before = snap()),
          onInput: (v) => (l.opacity = v / 100),
          onEnd: () => {
            rebuild(md, l.ch);
            if (before) commit(before, t("m3.tl.opacity"));
            before = null;
            changed("scene", "panels");
          },
        }),
        blend,
      );
    });
  const menu = (e: MouseEvent) => {
    const items: MenuItem[] = [
      { label: t("m3.tl.mergeDown"), disabled: !act || ls.indexOf(act) <= 0, run: () => act && op(t("m3.tl.mergeDown"), () => mergeDown(md, act.id)) },
      { label: t("m3.tl.up"), disabled: !act, run: () => act && op(t("m3.tl.up"), () => moveLayer(md, act.id, 1)) },
      { label: t("m3.tl.down"), disabled: !act, run: () => act && op(t("m3.tl.down"), () => moveLayer(md, act.id, -1)) },
      { label: t("m3.tl.fill"), disabled: !act, run: () => act && op(t("m3.tl.fill"), () => fillLayer(md, act)) },
    ];
    showMenu(e.clientX, e.clientY, items);
  };
  return h(
    "div",
    { class: "s3-lyr" },
    h(
      "div",
      { class: "s3-lyrhead" },
      h("span", {}, `${t("m3.tl.layers")} · ${channelName(TX.ch)}`),
      h("span", { class: "s3-sp" }),
      iconButton("plus", t("m3.tl.add"), () => op(t("m3.tl.add"), () => !!addLayer(md, TX.ch)), "s3-lyrb"),
      iconButton("trash", t("m3.tl.del"), () => act && op(t("m3.tl.del"), () => removeLayer(md, act.id)), "s3-lyrb"),
      iconButton("ellipsis", t("m3.tl.more"), menu, "s3-lyrb"),
    ),
    ...(rows.length ? rows : [h("div", { class: "s3-hint" }, t("m3.tl.none"))]),
  );
}

async function renameLayer(md: NonNullable<Obj3["mat"]>, l: { name: string }) {
  const { askName } = await import("../ui");
  const v = await askName(t("m3.tl.rename"), l.name, t("dlg.ok"), t("dlg.cancel"));
  if (!v) return;
  const b = snap();
  l.name = v;
  commit(b, t("m3.tl.rename"));
  changed("panels");
  void md;
}

/** Fills the active layer with the brush's colour (or value). */
function fillLayer(md: NonNullable<Obj3["mat"]>, l: { src?: string; ch: TexChannel }): boolean {
  const tg = paintTarget(md, l.ch);
  if (!tg?.layer) return false;
  const c = tg.base;
  const g = c.getContext("2d")!;
  g.fillStyle = texBrush().color;
  g.fillRect(0, 0, c.width, c.height);
  takeStroke(md, tg, c);
  return true;
}
