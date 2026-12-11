// Grease Pencil in the panels: the object's data tab (layers, drawings, materials, onion skin, Line Art) and the strip
// over the view while drawing (tool, material, width, where strokes go).
import { t } from "../i18n";
import { h, icon, iconButton } from "../ui";
import { drawFrame, frameAt, newLayer, type GPData, type LineArt } from "./gpencil";
import { GPT } from "./gpdraw";
import type { Obj3 } from "./model";
import { P } from "./panels";
import { changed, commit, E, nextRev, snap } from "./state";

// (panels.ts imports this file: its helpers are looked up when used)
const num = (...a: Parameters<typeof P.num>) => P.num(...a);
const row = (...a: Parameters<typeof P.row>) => P.row(...a);
const section = (...a: Parameters<typeof P.section>) => P.section(...a);
const check = (...a: Parameters<typeof P.check>) => P.check(...a);
const choice = <V extends string | number>(value: V, opts: [V, string][], apply: (v: V) => void) => P.choice(value, opts, apply);
const colorInput = (...a: Parameters<typeof P.colorInput>) => P.colorInput(...a);

const act = (o: Obj3, label: string, run: () => void) => {
  const b = snap();
  run();
  o.rev = nextRev();
  commit(b, label);
};

export function newLineArt(): LineArt {
  return { on: true, source: "scene", crease: 40, creases: true, borders: true, width: 0.04, mat: 0 };
}

function layersSection(o: Obj3, gp: GPData): HTMLElement {
  const rows = gp.layers
    .slice()
    .reverse()
    .map((l) => {
      const on = l.id === gp.active;
      const name = h("input", { class: "s3-gpname", value: l.name }) as HTMLInputElement;
      name.addEventListener("change", () => act(o, t("m3.gp.rename"), () => (l.name = name.value.trim() || l.name)));
      return h(
        "div",
        { class: `s3-gprow${on ? " on" : ""}`, onclick: (e: MouseEvent) => !(e.target as HTMLElement).closest("input, button") && act(o, t("m3.gp.activeLayer"), () => (gp.active = l.id)) },
        iconButton(l.show ? "eye" : "eyeOff", t("m3.gp.show"), () => act(o, t("m3.gp.show"), () => (l.show = !l.show)), "s3-ib"),
        iconButton(l.lock ? "lock" : "unlock", t("m3.gp.lock"), () => act(o, t("m3.gp.lock"), () => (l.lock = !l.lock)), "s3-ib"),
        name,
        h("span", { class: "s3-gpcount", title: t("m3.gp.drawings") }, String(l.frames.length)),
      );
    });
  const L = gp.layers.find((l) => l.id === gp.active);
  const i = L ? gp.layers.indexOf(L) : -1;
  return section(
    t("m3.gp.layers"),
    h("div", { class: "s3-gplist" }, ...rows),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => act(o, t("m3.gp.addLayer"), () => { const nl = newLayer(`${t("m3.gp.layer")} ${gp.layers.length + 1}`); gp.layers.push(nl); gp.active = nl.id; }) }, icon("plus", 13), t("m3.gp.addLayer")),
      iconButton("up", t("m3.gp.up"), () => i >= 0 && i < gp.layers.length - 1 && act(o, t("m3.gp.up"), () => gp.layers.splice(i + 1, 0, ...gp.layers.splice(i, 1))), "s3-ib"),
      iconButton("down", t("m3.gp.down"), () => i > 0 && act(o, t("m3.gp.down"), () => gp.layers.splice(i - 1, 0, ...gp.layers.splice(i, 1))), "s3-ib"),
      iconButton("trash", t("m3.gp.delLayer"), () => gp.layers.length > 1 && L && act(o, t("m3.gp.delLayer"), () => { gp.layers = gp.layers.filter((x) => x !== L); gp.active = gp.layers[gp.layers.length - 1].id; }), "s3-ib"),
    ),
    L ? row(t("m3.opacity"), num(L.opacity, (v) => ((L.opacity = Math.max(0, Math.min(1, v))), (o.rev = nextRev())), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
  );
}

function drawingsSection(o: Obj3, gp: GPData): HTMLElement {
  const L = gp.layers.find((l) => l.id === gp.active);
  const f = E.s.frame;
  const shown = L ? frameAt(L, f) : undefined;
  return section(
    t("m3.gp.drawings"),
    h("div", { class: "s3-hint" }, L ? (shown ? t("m3.gp.showing", { f: shown.f, n: shown.strokes.length }) : t("m3.gp.noDrawing")) : ""),
    L
      ? h(
          "div",
          { class: "s3-gpframes" },
          ...L.frames.map((fr) =>
            h("button", { class: `s3-gpfr${fr === shown ? " on" : ""}`, title: t("m3.gp.goFrame"), onclick: () => (E.s.frame = fr.f, changed("scene", "timeline", "panels")) }, String(fr.f)),
          ),
        )
      : null,
    L
      ? h(
          "div",
          { class: "s3-presets" },
          h("button", { class: "btn btn-sm", title: t("m3.gp.newDrawingTip"), onclick: () => act(o, t("m3.gp.newDrawing"), () => drawFrame(L, f)) }, icon("plus", 13), t("m3.gp.newDrawing")),
          h("button", {
            class: "btn btn-sm",
            title: t("m3.gp.copyDrawingTip"),
            disabled: !shown || shown.f === f,
            onclick: () => shown && act(o, t("m3.gp.copyDrawing"), () => (drawFrame(L, f).strokes = structuredClone(shown.strokes))),
          }, icon("copy", 13), t("m3.gp.copyDrawing")),
          h("button", {
            class: "btn btn-sm",
            disabled: !shown || shown.f !== Math.round(f),
            onclick: () => shown && act(o, t("m3.gp.delDrawing"), () => (L.frames = L.frames.filter((x) => x !== shown))),
          }, icon("trash", 13), t("m3.gp.delDrawing")),
        )
      : null,
  );
}

function matsSection(o: Obj3, gp: GPData): HTMLElement {
  const rows = gp.mats.map((m, i) =>
    h(
      "div",
      { class: `s3-gprow${i === gp.mat ? " on" : ""}`, onclick: (e: MouseEvent) => !(e.target as HTMLElement).closest("input, button, label") && act(o, t("m3.gp.material"), () => (gp.mat = i)) },
      h("label", { class: "s3-chk", title: t("m3.gp.line") }, (() => {
        const c = h("input", { type: "checkbox", class: "chk", checked: m.stroke !== null }) as HTMLInputElement;
        c.addEventListener("change", () => act(o, t("m3.gp.line"), () => (m.stroke = c.checked ? "#111111" : null)));
        return c;
      })()),
      m.stroke !== null ? colorInput(m.stroke, (v) => ((m.stroke = v), (o.rev = nextRev()))) : h("span", { class: "s3-gpnone" }),
      h("label", { class: "s3-chk", title: t("m3.gp.fill") }, (() => {
        const c = h("input", { type: "checkbox", class: "chk", checked: m.fill !== null }) as HTMLInputElement;
        c.addEventListener("change", () => act(o, t("m3.gp.fill"), () => (m.fill = c.checked ? "#e0b060" : null)));
        return c;
      })()),
      m.fill !== null ? colorInput(m.fill, (v) => ((m.fill = v), (o.rev = nextRev()))) : h("span", { class: "s3-gpnone" }),
      (() => {
        const n = h("input", { class: "s3-gpname", value: m.name }) as HTMLInputElement;
        n.addEventListener("change", () => act(o, t("m3.gp.rename"), () => (m.name = n.value.trim() || m.name)));
        return n;
      })(),
    ),
  );
  return section(
    t("m3.gp.materials"),
    h("div", { class: "s3-hint" }, t("m3.gp.matsNote")),
    h("div", { class: "s3-gplist" }, ...rows),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => act(o, t("m3.gp.addMat"), () => { gp.mats.push({ name: `${t("m3.gp.material")} ${gp.mats.length + 1}`, stroke: "#2060d0", fill: null }); gp.mat = gp.mats.length - 1; }) }, icon("plus", 13), t("m3.gp.addMat")),
    ),
  );
}

function lineArtSection(o: Obj3, gp: GPData): HTMLElement {
  const la = gp.lineart;
  const bump = () => (o.rev = nextRev());
  if (!la?.on)
    return section(
      t("m3.gp.lineArt"),
      h("div", { class: "s3-hint" }, t("m3.gp.lineArtNote")),
      h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => act(o, t("m3.gp.lineArt"), () => (gp.lineart = la ? { ...la, on: true } : newLineArt())) }, icon("pencil", 13), t("m3.gp.lineArtOn"))),
    );
  const targets: [string, string][] = la.source === "coll" ? (E.s.colls ?? []).map((c) => [c.id, c.name]) : E.s.objs.filter((x) => x.kind === "mesh").map((x) => [x.id, x.name]);
  return section(
    t("m3.gp.lineArt"),
    row(t("m3.gp.source"), choice(la.source, [["scene", t("m3.gp.srcScene")], ["coll", t("m3.gp.srcColl")], ["obj", t("m3.gp.srcObj")]], (v) => ((la.source = v), (la.target = undefined), bump()))),
    la.source !== "scene" ? row(la.source === "coll" ? t("m3.co.name") : t("m3.mod.object"), choice(la.target ?? "", [["", t("m3.none")], ...targets], (v) => ((la.target = v || undefined), bump()))) : null,
    row("", check(la.creases, (v) => ((la.creases = v), bump()), t("m3.gp.creases"))),
    la.creases ? row(t("m3.gp.creaseAngle"), num(la.crease, (v) => ((la.crease = Math.max(0, Math.min(180, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 180, unit: "°" })) : null,
    row("", check(la.borders, (v) => ((la.borders = v), bump()), t("m3.gp.borders"))),
    row(t("m3.gp.width"), num(la.width, (v) => ((la.width = Math.max(0.0005, v)), bump()), { step: 0.0005, dec: 4, min: 0.0005, max: 10, unit: " m" })),
    row(t("m3.gp.material"), choice(la.mat, gp.mats.map((m, i) => [i, m.name] as [number, string]), (v) => ((la.mat = v), bump()))),
    h("div", { class: "s3-hint" }, t("m3.gp.lineArtCam")),
    h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => act(o, t("m3.gp.lineArtOff"), () => (la.on = false)) }, icon("x", 13), t("m3.gp.lineArtOff"))),
  );
}

/** The data tab of a pencil object. */
export function gpTab(o: Obj3): HTMLElement[] {
  const gp = o.gp!;
  return [
    section(
      t("m3.gp.title"),
      h("div", { class: "s3-hint" }, t(E.mode === "draw" ? "m3.gp.drawing" : "m3.gp.howTo")),
      row(t("m3.gp.thickness"), num(gp.thick, (v) => ((gp.thick = Math.max(0.01, v)), (o.rev = nextRev())), { step: 0.01, dec: 2, min: 0.01, max: 100 })),
      row("", check(!!gp.px, (v) => ((gp.px = v), (o.rev = nextRev())), t("m3.gp.px"))),
      gp.px ? h("div", { class: "s3-hint" }, t("m3.gp.pxHint")) : null,
    ),
    layersSection(o, gp),
    drawingsSection(o, gp),
    matsSection(o, gp),
    section(
      t("m3.gp.onion"),
      row("", check(gp.onion.on, (v) => (gp.onion.on = v), t("m3.gp.onionOn"))),
      gp.onion.on ? row(t("m3.gp.before"), num(gp.onion.before, (v) => (gp.onion.before = Math.max(0, Math.min(10, Math.round(v)))), { step: 0.1, dec: 0, min: 0, max: 10 })) : null,
      gp.onion.on ? row(t("m3.gp.after"), num(gp.onion.after, (v) => (gp.onion.after = Math.max(0, Math.min(10, Math.round(v)))), { step: 0.1, dec: 0, min: 0, max: 10 })) : null,
      gp.onion.on ? row(t("m3.opacity"), num(gp.onion.opacity, (v) => (gp.onion.opacity = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
      h("div", { class: "s3-hint" }, t("m3.gp.onionNote")),
    ),
    lineArtSection(o, gp),
  ];
}

/** The strip over the view while drawing. */
export function gpToolBar(o: Obj3, rerender: () => void): HTMLElement {
  const gp = o.gp!;
  const seg = (v: typeof GPT.tool, ic: Parameters<typeof icon>[0], label: string) =>
    h("button", { class: `s3-segb${GPT.tool === v ? " on" : ""}`, title: label, onclick: () => ((GPT.tool = v), rerender()) }, icon(ic, 14), label);
  const sel = h("select", { class: "sel s3-sel" }, ...gp.mats.map((m, i) => h("option", { value: String(i), selected: i === gp.mat }, m.name))) as HTMLSelectElement;
  sel.addEventListener("change", () => act(o, t("m3.gp.material"), () => (gp.mat = Number(sel.value))));
  const lay = h("select", { class: "sel s3-sel" }, ...gp.layers.slice().reverse().map((l) => h("option", { value: l.id, selected: l.id === gp.active }, l.name))) as HTMLSelectElement;
  lay.addEventListener("change", () => act(o, t("m3.gp.activeLayer"), () => (gp.active = lay.value)));
  const m = gp.mats[gp.mat];
  return h(
    "div",
    { class: "s3-tpbar s3-gpbar" },
    h("div", { class: "s3-seg" }, seg("draw", "pencil", t("m3.gp.draw")), seg("erase", "eraser", t("m3.gp.erase"))),
    GPT.tool === "draw"
      ? h(
          "span",
          { class: "s3-gpbarw" },
          h("span", { class: "s3-gpsw", style: `background:${m?.fill ?? "transparent"};border-color:${m?.stroke ?? "#888"}` }),
          sel,
          h("span", { class: "s3-plabel" }, t("m3.gp.width")),
          num(GPT.width, (v) => (GPT.width = Math.max(0.0005, v)), { step: 0.0005, dec: 4, min: 0.0005, max: 10, unit: " m" }),
          choice(GPT.place, [["origin", t("m3.gp.onPlane")], ["surface", t("m3.gp.onSurface")]], (v) => ((GPT.place = v), rerender())),
        )
      : h("span", { class: "s3-gpbarw" }, h("span", { class: "s3-plabel" }, t("m3.gp.radius")), num(GPT.radius, (v) => (GPT.radius = Math.max(2, v)), { step: 0.2, dec: 0, min: 2, max: 400, unit: " px" })),
    h("span", { class: "s3-plabel" }, t("m3.gp.layer")),
    lay,
  );
}
