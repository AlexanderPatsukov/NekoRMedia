// The Paint workspace: a raster editor in its own tab (layers, brushes, selections, fill, gradient, shapes, text,
// crop, adjustments). Pictures go to the timeline with "Insert into video"; screenshots come in with Ctrl+V.
import { keyName } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { S } from "../store";
import { pause } from "../player";
import { askName, dialog, field, h, icon, iconButton, select, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { BLENDS, PaintDoc, alphaToGrey, type SmartFilter, canvas, setDeep, isDeep, readPx, readPix, writePx, pixCanvas, MAX_SIDE, tooBig, tooBigError, clipToSelection, cloneCanvas, ctx2d, floodMask, floodMaskDoc, greyCanvas, isPixel, liveText, liveVec, maskAlpha, maskBounds, maskEdge, type Blend, type Layer, type Override, type Rect } from "./doc";
import { ADJ_KINDS, ADJ_LABEL, adjDialog, autoLevels, defaultAdj, equalize, shadowsHighlights, slider, type AdjKind } from "./adjust";
import { cloneSubs, drawPathUI, ellipseSub, flattenSub, hitPath, insidePath, mapSubs, maskToSubs, newPath, node, polySub, rectSub, renderVec, smoothSub, splitAt, subsPath, type PathData, type SubPath, type VecShape } from "./paths";
import { FILTERS, FILTER_GROUPS, runFilter, type FilterKind } from "./filters";
import { placedSmart, renderSmart, smartFilter, smartXf, toSmart } from "./smart";
import { subjectMask } from "../bgremove";
import { addStops, grad2, gradCss, gradEditor, gradLut, type Grad } from "./gradient";
import { dragByHeader } from "./styledlg";
import { FEATURES, fontAxes, onFontFxReady, parseTags, tagsString } from "./fontfx";
import { textStylesPanel, refreshTextStyles } from "./textstyles";
import { WARP_STYLES, addRun, editorCss, listFonts, renderText, shiftRuns, textBounds, type CharStyle, type Run, type TextAlign, type TextData, type TextStyle, type TextWarp, type WarpStyle } from "./text";
import { pathWalker } from "./paths";
import { BLEND_LABEL, FX_LABEL, layerStyleDialog } from "./styledlg";
import { FX_KEYS, fxDerive, fxPatterns, fxTouch, hasFx, type FxKey, type LayerFx } from "./layerfx";
import { IMAGE_EXT, canvasBytes, taggedBytes, openPsdFile, savePsd, autosaveDocs, dropAutosave, restoreDocs, copyPixels, docFromFile, exportImage, imageCanvas, insertIntoVideo, loadImage, openDocFile, pickImages, readClipboard, saveDoc, videoFrame } from "./io";
import { BRUSH_DEFAULT, PRESETS, StrokeEngine, TIPS, addCustomTip, customTips, drawDab, loadCustomTips, paintDabs, readAbr, removeCustomTip, rgbOf, strokePreview, tipCanvas, type BrushSettings, type Dab, type Preset, type TipName } from "./brush";
import { contentFillWorkspace } from "./caf";
import { blendIn, border, dilate, erode, feather, heal, healAsync, pixelAdjust, regionBlur, regionCopy, regionFilter, regionTone, scratchCanvas, sharpenCanvas, type PixelAdjust, type ToneRange } from "./retouch";
import { dragXf, drawXf, grabXf, hitXf, isAffine, renderXf, resetXf, setMode, snap, startXf, turnXf, xfCursor, xfMask, xfMatrix, type Handle, type Xf, type XfMode, type XfSnap } from "./transform";
import { liquifyDialog } from "./liquify";
import { gpuReadLayer, gpuReadView, gpuStage, gpuState, gpuUsable, gpuViewReady, runAdj } from "./gpu";
import { compsOpen, editFillLayer, fillLayerMenu, importPresets, refreshLayerComps, toggleLayerComps, vectorMaskMenu, type Host } from "./extras";
import { psdHooks } from "./psd";
import { alignHomography, mergeHdr, panoramaMasks, photomerge, stackMasks, warpByH } from "./stacks";
import { colorView, isPress, labMerge, labPlane, modeChannels, needsColorView, profileDialog, proofKinds, syncPicker, toCmyk, toLabMode, toRgbMode, type ProofOpts } from "./colormgmt";
import { exportAnimation, refreshTimeline, timelineOpen, toggleTimeline } from "./anim";
import { clearScratch, commandFor, comboName, isFreed, preferencesDialog, prefs, shortcutsDialog, withKeys, workspaceMenu, type Layout } from "./prefs";
import { loadPlugins, pluginFilterMenu, scriptsMenu, type ScriptHost } from "./scripting";
import { refineHair, removeMask, skyDialog, skyLayers, smoothSkin, skinDialog } from "./ai";
import { RAW_EXT, cameraRawDialog, decodeRaw, developCanvas, isRaw, picOfCanvas, type RawPic } from "./camraw";
import { OTHER_EXT, exportOther, isOther, openOther } from "./formats";
import { contentScaleDialog, perspectiveCropDialog, perspectiveWarpDialog, puppetWarpDialog, unwarpQuad } from "./warps";
import { api, fileUrl } from "../backend";
loadCustomTips();
import { open, save } from "@tauri-apps/plugin-dialog";
import { openColorPicker, pickerOpen, pickerSample } from "../colorpicker";

type ToolId =
  | "move" | "artboard" | "marquee" | "ellipse" | "lasso" | "polyLasso" | "magnetic" | "quickSel" | "objectSel" | "wand"
  | "crop" | "eyedropper" | "heal" | "remove" | "healBrush" | "patch" | "contentMove" | "redEye" | "clone" | "historyBrush"
  | "brush" | "pencil" | "colorReplace" | "mixer" | "eraser" | "bgEraser" | "magicEraser" | "gradient" | "fill"
  | "blur" | "sharpen" | "smudge" | "dodge" | "burn" | "sponge" | "pen" | "freePen" | "text" | "pathSelect"
  | "directSelect" | "shape" | "hand" | "rotateView" | "zoom";

/** Tools in toolbar groups (one button per group, the others behind a right-click or a long press, as in Photoshop). */
const TOOLS: { id: ToolId; icon: IconName; key: string; label: I18nKey; group: string }[] = [
  { id: "move", icon: "move", key: "V", label: "pt.tool.move", group: "move" },
  { id: "artboard", icon: "frame", key: "V", label: "pt.tool.artboard", group: "move" },
  { id: "marquee", icon: "marquee", key: "M", label: "pt.tool.marquee", group: "marquee" },
  { id: "ellipse", icon: "marqueeEllipse", key: "M", label: "pt.tool.ellipse", group: "marquee" },
  { id: "lasso", icon: "lasso", key: "L", label: "pt.tool.lasso", group: "lasso" },
  { id: "polyLasso", icon: "lassoPoly", key: "L", label: "pt.tool.polyLasso", group: "lasso" },
  { id: "magnetic", icon: "magnet", key: "L", label: "pt.tool.magnetic", group: "lasso" },
  { id: "objectSel", icon: "objectSel", key: "W", label: "pt.tool.objectSel", group: "wand" },
  { id: "quickSel", icon: "sparkle", key: "W", label: "pt.tool.quickSel", group: "wand" },
  { id: "wand", icon: "magicWand", key: "W", label: "pt.tool.wand", group: "wand" },
  { id: "crop", icon: "crop", key: "C", label: "pt.tool.crop", group: "crop" },
  { id: "eyedropper", icon: "pipette", key: "I", label: "pt.tool.eyedropper", group: "eyedropper" },
  { id: "heal", icon: "bandage", key: "J", label: "pt.tool.heal", group: "heal" },
  { id: "remove", icon: "wand", key: "J", label: "pt.tool.remove", group: "heal" },
  { id: "healBrush", icon: "bandage", key: "J", label: "pt.tool.healBrush", group: "heal" },
  { id: "patch", icon: "patch", key: "J", label: "pt.tool.patch", group: "heal" },
  { id: "contentMove", icon: "move", key: "J", label: "pt.tool.contentMove", group: "heal" },
  { id: "redEye", icon: "target", key: "J", label: "pt.tool.redEye", group: "heal" },
  { id: "brush", icon: "brush", key: "B", label: "pt.tool.brush", group: "brush" },
  { id: "pencil", icon: "pencil", key: "B", label: "pt.tool.pencil", group: "brush" },
  { id: "colorReplace", icon: "paint", key: "B", label: "pt.tool.colorReplace", group: "brush" },
  { id: "mixer", icon: "mixer", key: "B", label: "pt.tool.mixer", group: "brush" },
  { id: "clone", icon: "stamp", key: "S", label: "pt.tool.clone", group: "clone" },
  { id: "historyBrush", icon: "history", key: "Y", label: "pt.tool.historyBrush", group: "historyBrush" },
  { id: "eraser", icon: "eraser", key: "E", label: "pt.tool.eraser", group: "eraser" },
  { id: "bgEraser", icon: "eraser", key: "E", label: "pt.tool.bgEraser", group: "eraser" },
  { id: "magicEraser", icon: "wand", key: "E", label: "pt.tool.magicEraser", group: "eraser" },
  { id: "gradient", icon: "gradient", key: "G", label: "pt.tool.gradient", group: "fill" },
  { id: "fill", icon: "bucket", key: "G", label: "pt.tool.fill", group: "fill" },
  { id: "blur", icon: "droplets", key: "", label: "pt.tool.blur", group: "blur" },
  { id: "sharpen", icon: "focus", key: "", label: "pt.tool.sharpen", group: "blur" },
  { id: "smudge", icon: "fingerprint", key: "", label: "pt.tool.smudge", group: "blur" },
  { id: "dodge", icon: "sun", key: "O", label: "pt.tool.dodge", group: "dodge" },
  { id: "burn", icon: "flame", key: "O", label: "pt.tool.burn", group: "dodge" },
  { id: "sponge", icon: "eclipse", key: "O", label: "pt.tool.sponge", group: "dodge" },
  { id: "pen", icon: "pen", key: "P", label: "pt.tool.pen", group: "pen" },
  { id: "freePen", icon: "freePen", key: "P", label: "pt.tool.freePen", group: "pen" },
  { id: "text", icon: "type", key: "T", label: "pt.tool.text", group: "text" },
  { id: "pathSelect", icon: "pathSelect", key: "A", label: "pt.tool.pathSelect", group: "pathSel" },
  { id: "directSelect", icon: "directSelect", key: "A", label: "pt.tool.directSelect", group: "pathSel" },
  { id: "shape", icon: "shapes", key: "U", label: "pt.tool.shape", group: "shape" },
  { id: "hand", icon: "hand", key: "H", label: "pt.tool.hand", group: "hand" },
  { id: "rotateView", icon: "rotateView", key: "R", label: "pt.tool.rotateView", group: "hand" },
  { id: "zoom", icon: "zoomIn", key: "Z", label: "pt.tool.zoom", group: "zoom" },
];
const GROUPS = [...new Set(TOOLS.map((x) => x.group))];
const toolDef = (id: ToolId) => TOOLS.find((x) => x.id === id)!;

/** Tools that paint with a brush tip (each keeps its own brush). */
const BRUSH_TOOLS = new Set<ToolId>(["brush", "pencil", "colorReplace", "mixer", "eraser", "bgEraser", "heal", "remove", "healBrush", "clone", "historyBrush", "blur", "sharpen", "smudge", "dodge", "burn", "sponge"]);
const RETOUCH = new Set<ToolId>(["blur", "sharpen", "smudge", "dodge", "burn", "sponge", "mixer", "bgEraser"]);
const PATH_TOOLS = new Set<ToolId>(["pen", "freePen", "pathSelect", "directSelect"]);
const TOOL_BRUSH: Partial<Record<ToolId, Partial<BrushSettings>>> = {
  pencil: { size: 4, hardness: 100, spacing: 5, pressureSize: false },
  colorReplace: { size: 40, hardness: 60 },
  mixer: { size: 40, hardness: 40, spacing: 6 },
  eraser: { size: 40, hardness: 70 },
  bgEraser: { size: 60, hardness: 80, spacing: 10 },
  heal: { size: 30, hardness: 60, spacing: 8 },
  healBrush: { size: 40, hardness: 50, spacing: 8 },
  clone: { size: 60, hardness: 40, spacing: 8 },
  historyBrush: { size: 50, hardness: 40, spacing: 8 },
  blur: { size: 60, hardness: 0, spacing: 15 },
  sharpen: { size: 50, hardness: 0, spacing: 20 },
  smudge: { size: 40, hardness: 30, spacing: 6 },
  dodge: { size: 80, hardness: 0, spacing: 15 },
  burn: { size: 80, hardness: 0, spacing: 15 },
  sponge: { size: 80, hardness: 0, spacing: 15, flow: 50 },
};

type ShapeKind = "rect" | "rrect" | "ellipse" | "polygon" | "star" | "line" | "arrow";
type GradType = "linear" | "radial" | "angle" | "reflected" | "diamond";

/** Tool options, remembered between sessions. */
const O = {
  color: "#ff3b30",
  color2: "#ffffff",
  tolerance: 32,
  contiguous: true,
  sampleAll: false,
  sampleSize: 1,
  /** opacity of fills, gradients and the magic eraser */
  fillOpacity: 100,
  shape: "rect" as ShapeKind,
  shapeFill: true,
  shapeStroke: false,
  strokeW: 8,
  shapeLayer: true,
  /** shape tool: a vector shape layer, a path, or pixels on the layer */
  shapeMode: "shape" as "shape" | "path" | "pixels",
  /** pen: draws a path or a shape layer */
  penMode: "path" as "path" | "shape",
  mixWet: 50,
  mixLoad: 60,
  bgTolerance: 40,
  bgProtect: false,
  redEyePupil: 50,
  redEyeDarken: 50,
  magWidth: 10,
  magFreq: 57,
  patchMode: "normal" as "normal" | "content",
  cmMode: "move" as "move" | "extend",
  radius: 24,
  sides: 6,
  starInner: 50,
  font: "Inter Variable",
  fontSize: 96,
  weight: 700,
  italic: false,
  underline: false,
  strike: false,
  caps: false,
  align: "left" as TextAlign,
  leading: 120,
  tracking: 0,
  hscale: 100,
  vscale: 100,
  textOutline: 0,
  outlineColor: "#000000",
  smallCaps: false,
  noKerning: false,
  baselineShift: 0,
  script: null as "sup" | "sub" | null,
  /** OpenType features and variable font axes (CSS settings strings) */
  features: undefined as string | undefined,
  axes: undefined as string | undefined,
  /** paragraph settings */
  vertical: false,
  hyphenate: false,
  indentLeft: 0,
  indentRight: 0,
  spaceBefore: 0,
  spaceAfter: 0,
  gradTransparent: false,
  /** the gradient tool's gradient (null = foreground to background) */
  grad: null as Grad | null,
  gradType: "linear" as GradType,
  gradReverse: false,
  feather: 0,
  mqStyle: "normal" as "normal" | "ratio" | "size",
  mqW: 16,
  mqH: 9,
  autoSelect: false,
  cloneAligned: true,
  cloneAll: false,
  /** spot healing brush and Remove tool take their patches from all visible layers */
  healAll: false,
  /** blur / sharpen / smudge strength, % */
  strength: 50,
  /** dodge / burn exposure, % */
  exposure: 40,
  range: "midtones" as ToneRange,
  spongeMode: "desaturate" as "saturate" | "desaturate",
  rulers: false,
  /** composite and filter on the graphics card (WebGL2) */
  gpu: true,
  showGuides: true,
  lockGuides: false,
  showGrid: false,
  gridSize: 50,
  snap: true,
  /** View → Proof colours */
  proof: false,
  /** View → Proof Setup: a press or an RGB profile */
  proofKind: "coated",
  /** Proof Setup → Simulate paper colour */
  proofPaper: false,
  /** View → Gamut Warning */
  gamut: false,
  sideTop: "navigator" as "navigator" | "history" | "swatches",
  sideBottom: "layers" as "layers" | "channels" | "paths",
  swatches: [] as string[],
  brushes: {} as Record<string, BrushSettings>,
  userPresets: [] as Preset[],
  /** the tool each toolbar group shows */
  groupTool: {} as Record<string, ToolId>,
};
try {
  const saved = JSON.parse(localStorage.getItem("nv.paint") ?? "{}");
  // brush settings of older versions (one brush for all tools)
  if (saved && !saved.brushes && saved.size) saved.brushes = { brush: { size: saved.size, hardness: saved.hardness, opacity: saved.opacity, flow: saved.flow } };
  if (saved && typeof saved.opacity === "number" && saved.fillOpacity === undefined) saved.fillOpacity = saved.opacity;
  if (saved && saved.weight === undefined && saved.bold === false) saved.weight = 400;
  delete saved?.bold;
  Object.assign(O, saved);
} catch {}
for (const k of Object.keys(O.brushes)) O.brushes[k] = { ...BRUSH_DEFAULT, ...TOOL_BRUSH[k as ToolId], ...O.brushes[k] };
gpuState.enabled = O.gpu !== false;

/** The brush of a tool (created with that tool's defaults on first use). */
function brushOf(id: ToolId): BrushSettings {
  return (O.brushes[id] ??= { ...BRUSH_DEFAULT, ...TOOL_BRUSH[id] });
}
const B = () => brushOf(tool);
function saveOpts() {
  try {
    localStorage.setItem("nv.paint", JSON.stringify(O));
  } catch {}
}

const PALETTE = ["#000000", "#ffffff", "#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#00c7be", "#0a84ff", "#5e5ce6", "#bf5af2", "#ff2d55", "#8e8e93"];

/** A menu label as a dialog title (without the trailing ellipsis). */
const bare = (k: I18nKey) => t(k).replace(/…$/, "");

// ------------------------------------------------------------ state

const docs: PaintDoc[] = [];
let doc: PaintDoc | null = null;
let tool: ToolId = "brush";
let active = false;

let root: HTMLElement;
let stage: HTMLElement;
let cv: HTMLCanvasElement;
let g: CanvasRenderingContext2D;
let tabsEl: HTMLElement;
let insertBtn: HTMLButtonElement | undefined;
let optsEl: HTMLElement;
let toolsEl: HTMLElement;
let layersEl: HTMLElement;
let layerCtl: HTMLElement;
let emptyEl: HTMLElement;
let infoEl: HTMLElement;
let swPrimary: HTMLElement;
let swSecondary: HTMLElement;
let swatchesEl: HTMLElement;
let undoBtn: HTMLButtonElement;
let redoBtn: HTMLButtonElement;

/** composite of all layers (doc-sized), rebuilt when the doc changes or a preview runs */
let comp: HTMLCanvasElement | null = null;
let compRev = -1;
let compDoc: PaintDoc | null = null;
/** the preview canvas `comp` was last made with, and the document's version then: a stroke redoes only what changed */
let compPv: HTMLCanvasElement | null = null;
let compPvRev = -1;
/** counts changes to `comp`; `compPart` is what the last one redid (a rectangle, or undefined: all of it) */
let compGen = 0;
let compPart: Rect | undefined;
/**
 * The stage's picture is composed on the graphics card and kept there (`comp` is then only brought up to date when
 * something reads its pixels); `compBehind` is what of `comp` is behind it (null: none, undefined: all of it).
 */
let compOnCard = false;
let compBehind: Rect | null | undefined = null;
/** `comp` is made again in full next time */
function dropComp() {
  compRev = -1;
  compPv = null;
}
/** a layer shown with different pixels while a tool works (stroke, move, adjustment preview) */
let preview: Override | null = null;
let mouse: [number, number] | null = null;
let spaceDown = false;
let altDown = false;
/** polygonal lasso in progress: corners so far and the point under the pointer */
let poly: { pts: [number, number][]; cur: [number, number]; op: "replace" | "add" | "subtract" } | null = null;
/** free transform in progress */
let xf: Xf | null = null;
/** clone stamp: the Alt-clicked source, and the source-to-brush offset of aligned strokes */
let cloneSrc: [number, number] | null = null;
let cloneOff: [number, number] | null = null;
/** the right-click after Alt+right-drag resizing must not open the brush popup */
let suppressCtx = false;
let lastMoveAt = 0;
/** painting goes to the active layer's mask (its mask thumbnail was clicked) */
let maskEdit = false;
/** Alt+click on a mask thumbnail: the mask is shown instead of the picture */
let maskView = false;
/** quick mask mode (Q): the selection as a grey channel painted with any tool */
let quick: HTMLCanvasElement | null = null;
/** an alpha channel picked in the Channels panel: tools paint on it */
let chanEdit: string | null = null;
/** colour channels shown and edited (Channels panel): R, G, B */
let chanShow: [boolean, boolean, boolean] = [true, true, true];
/** a CMYK or Lab document's one channel shown alone (-1: all) */
let inkShow = -1;
/** the name history gives the next step: the menu command or shortcut being run */
let lastCmd = "";
const QUICK = "__quick";
const CHAN = "__chan";
/** tools on one Lab channel of the active layer (a Lab document with L, a or b picked in the Channels panel) */
const LABCH = "__lab";

export const paintActive = () => active;

// ------------------------------------------------------------ view

function fitView(d: PaintDoc, rot = d.view?.rot ?? 0) {
  const cw = stage.clientWidth - (O.rulers ? RULER : 0),
    ch = stage.clientHeight - (O.rulers ? RULER : 0);
  const c = Math.abs(Math.cos(rot)),
    s = Math.abs(Math.sin(rot));
  const bw = d.w * c + d.h * s,
    bh = d.w * s + d.h * c;
  const zoom = Math.max(0.02, Math.min(1, (cw - 48) / bw, (ch - 48) / bh));
  const off = O.rulers ? RULER : 0;
  // the picture's centre in the middle of the stage
  const mx = off + cw / 2,
    my = off + ch / 2;
  const cx = (d.w / 2) * zoom,
    cy = (d.h / 2) * zoom;
  const v = { zoom, rot, x: mx - (Math.cos(rot) * cx - Math.sin(rot) * cy), y: my - (Math.sin(rot) * cx + Math.cos(rot) * cy) };
  // a hidden stage (Paint behind another workspace while a picture opens or the session comes back) has no size:
  // the fit waits until it has one, or the picture stayed at 2% in the stage's top-left corner
  if (cw > 64 && ch > 64) d.view = v;
  return v;
}
function view() {
  return doc!.view ?? fitView(doc!);
}
/** Document point to stage pixels (the view may be zoomed, panned and rotated). */
function toScreen(p: [number, number]): [number, number] {
  const v = view();
  const c = Math.cos(v.rot ?? 0),
    s = Math.sin(v.rot ?? 0);
  return [v.x + v.zoom * (c * p[0] - s * p[1]), v.y + v.zoom * (s * p[0] + c * p[1])];
}
/** A stroke made in a second view (Window → New view): pointer input maps through that view instead. */
let altView: { cv: HTMLCanvasElement; v: { zoom: number; x: number; y: number } } | null = null;
/** The canvas pointer input comes from (the main one, or a second view while painting there). */
const cvRect = () => (altView?.cv ?? cv).getBoundingClientRect();
function toDoc(e: { clientX: number; clientY: number }): [number, number] {
  const r = cvRect();
  return toDocXY([e.clientX - r.left, e.clientY - r.top]);
}
/** Rotate view (R): turns the view around the stage's centre. */
function rotateView(rad: number, absolute = false) {
  const v = view();
  const cur = v.rot ?? 0;
  let next = absolute ? rad : cur + rad;
  next = Math.atan2(Math.sin(next), Math.cos(next));
  const d = next - cur;
  const cx = stage.clientWidth / 2,
    cy = stage.clientHeight / 2;
  const ox = v.x - cx,
    oy = v.y - cy;
  v.x = cx + Math.cos(d) * ox - Math.sin(d) * oy;
  v.y = cy + Math.sin(d) * ox + Math.cos(d) * oy;
  v.rot = next;
  edgeCache = null;
  draw();
}
function zoomAt(f: number, sx: number, sy: number) {
  const v = view();
  const z = Math.min(64, Math.max(0.02, v.zoom * f));
  v.x = sx - ((sx - v.x) * z) / v.zoom;
  v.y = sy - ((sy - v.y) * z) / v.zoom;
  v.zoom = z;
  draw();
}
function zoomCenter(f: number) {
  zoomAt(f, stage.clientWidth / 2, stage.clientHeight / 2);
}
function zoomTo(z: number) {
  zoomCenter(z / view().zoom);
}

// ------------------------------------------------------------ drawing the screen

let raf = 0;
function draw() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    render();
  });
}

let checker: CanvasPattern | null = null;
function checkerPattern() {
  if (checker) return checker;
  const c = canvas(16, 16);
  const x = ctx2d(c);
  x.fillStyle = "#cfcfcf";
  x.fillRect(0, 0, 16, 16);
  x.fillStyle = "#a9a9a9";
  x.fillRect(0, 0, 8, 8);
  x.fillRect(8, 8, 8, 8);
  checker = g.createPattern(c, "repeat");
  return checker!;
}

/**
 * Brings the stage's picture up to date: on the graphics card where it takes the picture (nothing is read back),
 * else in `comp`. During a stroke only the part that changed is done again.
 */
function picture(d: PaintDoc) {
  if (compRev === d.rev && compDoc === d && !preview) return;
  const pv = preview;
  // the same preview as last time on the same document: only the part of it that changed since
  let r = pv && !pv.many && compDoc === d && compPv === pv.canvas && compPvRev === d.rev ? pv.dirty : undefined;
  if (r) r = cutRect(r, d.w, d.h);
  if (r === null) {
    // nothing new to show
  } else {
    const wasOnCard = compOnCard;
    let done = false;
    if (gpuUsable(d.w, d.h)) {
      const part = r && wasOnCard && gpuViewReady(d.w, d.h) ? r : undefined;
      done = d.composeView(pv ?? undefined, part);
      if (done) {
        compOnCard = true;
        compBehind = part ? joinRect(wasOnCard ? compBehind : null, part) : undefined;
        compPart = part;
        compGen++;
      }
    }
    if (!done) {
      // the 2D path: the screen's copy stays 8-bit (the GPU dithers into it), whatever the document's depth
      const fresh = !comp || comp.width !== d.w || comp.height !== d.h;
      if (fresh) comp = memCanvas(d.w, d.h);
      const x = ctx2d(comp!);
      const part = r && !fresh && !wasOnCard ? r : undefined;
      if (part) {
        x.clearRect(...part);
        d.compose(x, pv!, part);
      } else {
        x.clearRect(0, 0, d.w, d.h);
        d.compose(x, pv ?? undefined);
      }
      compOnCard = false;
      compBehind = null;
      compPart = part;
      compGen++;
    }
  }
  if (pv) pv.dirty = null;
  compRev = pv ? -1 : d.rev;
  compDoc = d;
  compPv = pv?.canvas ?? null;
  compPvRev = d.rev;
}
/** The picture in a canvas kept in memory, for what reads its pixels (brought up from the card where it is behind). */
function composite(d: PaintDoc): HTMLCanvasElement {
  picture(d);
  if (!compOnCard) return comp!;
  if (!comp || comp.width !== d.w || comp.height !== d.h) {
    comp = memCanvas(d.w, d.h);
    compBehind = undefined;
  }
  if (compBehind !== null) {
    const r: Rect = compBehind ?? [0, 0, d.w, d.h];
    const img = gpuReadView(r);
    const x = ctx2d(comp);
    if (img) x.putImageData(img, r[0], r[1]);
    else {
      // the card lost its copy
      x.clearRect(0, 0, d.w, d.h);
      d.compose(x, preview ?? undefined);
    }
    compBehind = null;
  }
  return comp;
}
/** The picture at a small size (thumbnails), from the card's copy where the stage uses one. */
function smallPicture(d: PaintDoc, w: number, h: number): HTMLCanvasElement {
  const out = canvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  const x = ctx2d(out);
  picture(d);
  const gc = compOnCard ? gpuStage(out.width, out.height, 0, 0, out.width / d.w, 0, false) : null;
  if (gc) x.drawImage(gc, 0, 0);
  else {
    x.imageSmoothingQuality = "high";
    x.drawImage(composite(d), 0, 0, out.width, out.height);
  }
  return out;
}
/** What the stage shows is the picture itself (not a mask, some channels or a colour proof). */
function plainView(d: PaintDoc): boolean {
  if (maskView && d.layer()?.mask) return false;
  if (d.mode === "rgb" && !chanShow.every(Boolean)) return false;
  return !needsColorView(d, proofOpts(d));
}
/** The card's picture drawn at screen size on the card, kept in a screen-sized canvas until the picture or the view changes. */
let stageCard: { c: HTMLCanvasElement; key: string } | null = null;
function cardStage(v: { x: number; y: number; zoom: number; rot?: number }, dpr: number): HTMLCanvasElement | null {
  const w = cv.width,
    h = cv.height;
  const key = `${w}x${h}|${dpr}|${v.x}|${v.y}|${v.zoom}|${v.rot}|${compGen}`;
  if (stageCard?.key === key) return stageCard.c;
  const gc = gpuStage(w, h, v.x * dpr, v.y * dpr, v.zoom * dpr, v.rot ?? 0, v.zoom >= 2);
  if (!gc) return null;
  let c = stageCard?.c;
  if (!c || c.width !== w || c.height !== h) {
    c = document.createElement("canvas");
    c.width = w;
    c.height = h;
  }
  const x = ctx2d(c);
  x.globalCompositeOperation = "copy";
  x.drawImage(gc, 0, 0);
  x.globalCompositeOperation = "source-over";
  stageCard = { c, key };
  return c;
}
/**
 * An 8-bit canvas kept in memory, not on the graphics card. The browser moves big canvases off the card anyway once
 * its budget is used up (a big picture with its history), and then every frame that drew one sent all of it to the
 * card again; kept here on purpose, the screen copies and their partial updates stay cheap either way.
 */
function memCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  c.getContext("2d", { willReadFrequently: true });
  return c;
}
/** The picture as the stage shows it, at screen size (made again only when the picture or the view changed). */
let stageBuf: { c: HTMLCanvasElement; key: string; gen: number; src: HTMLCanvasElement } | null = null;
function stageImage(src: HTMLCanvasElement, v: { x: number; y: number; zoom: number; rot?: number }, dpr: number): HTMLCanvasElement {
  const w = cv.width,
    h = cv.height;
  const key = `${w}x${h}|${dpr}|${v.x}|${v.y}|${v.zoom}|${v.rot}`;
  if (stageBuf && stageBuf.key === key && stageBuf.src === src && stageBuf.gen === compGen) return stageBuf.c;
  const c = stageBuf && stageBuf.c.width === w && stageBuf.c.height === h ? stageBuf.c : memCanvas(w, h);
  const x = ctx2d(c);
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.clearRect(0, 0, w, h);
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.translate(v.x, v.y);
  if (v.rot) x.rotate(v.rot);
  x.scale(v.zoom, v.zoom);
  x.imageSmoothingEnabled = v.zoom < 2;
  x.drawImage(src, 0, 0);
  x.setTransform(1, 0, 0, 1, 0, 0);
  stageBuf = { c, key, gen: compGen, src };
  return c;
}
/** A rectangle on whole pixels inside w×h; null when nothing is left of it. */
function cutRect(r: Rect, w: number, h: number): Rect | null {
  const x0 = Math.max(0, Math.floor(r[0])),
    y0 = Math.max(0, Math.floor(r[1]));
  const x1 = Math.min(w, Math.ceil(r[0] + r[2])),
    y1 = Math.min(h, Math.ceil(r[1] + r[3]));
  return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}
/** Two changed parts as one (undefined: all of it; null: none). */
function joinRect(a: Rect | null | undefined, b: Rect | null | undefined): Rect | null | undefined {
  if (a === undefined || b === undefined) return undefined;
  if (!a || !b) return a ?? b;
  const x0 = Math.min(a[0], b[0]),
    y0 = Math.min(a[1], b[1]);
  return [x0, y0, Math.max(a[0] + a[2], b[0] + b[2]) - x0, Math.max(a[1] + a[3], b[1] + b[3]) - y0];
}

let antsPhase = 0;
function render() {
  const dpr = devicePixelRatio || 1;
  const cw = stage.clientWidth,
    ch = stage.clientHeight;
  if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
    cv.width = Math.round(cw * dpr);
    cv.height = Math.round(ch * dpr);
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#1a1a1a";
  g.fillRect(0, 0, cw, ch);
  emptyEl.hidden = !!doc;
  if (!doc) return;
  const d = doc;
  const v = view();
  picture(d);
  g.save();
  g.translate(v.x, v.y);
  if (v.rot) g.rotate(v.rot);
  g.scale(v.zoom, v.zoom);
  // transparency checkerboard (screen-sized squares)
  const pat = checkerPattern();
  pat.setTransform(new DOMMatrix().scale(1 / v.zoom));
  g.fillStyle = pat;
  g.fillRect(0, 0, d.w, d.h);
  // the picture straight from the graphics card, or (a mask, channels, a proof, the CPU path) from memory
  const onCard = !smPreview && compOnCard && plainView(d) ? cardStage(v, dpr) : null;
  const c = onCard ? null : composite(d);
  const img = onCard ?? smPreview ?? viewImage(d, c!);
  if (onCard) {
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(onCard, 0, 0);
    g.restore();
  } else if (img === c || img === viewCache?.c) {
    // the picture (kept in memory) goes through a screen-sized copy: drawing it whole would send all of it every frame
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(stageImage(img, v, dpr), 0, 0);
    g.restore();
  } else {
    g.imageSmoothingEnabled = v.zoom < 2;
    g.drawImage(img, 0, 0);
    g.imageSmoothingEnabled = true;
  }
  drawOverlays(d, v.zoom);
  // selection
  const lw = 1 / v.zoom;
  const ants = (p: Path2D) => {
    g.lineWidth = lw;
    g.setLineDash([4 * lw, 4 * lw]);
    g.strokeStyle = "#000";
    g.lineDashOffset = antsPhase * lw;
    g.stroke(p);
    g.strokeStyle = "#fff";
    g.lineDashOffset = (antsPhase + 4) * lw;
    g.stroke(p);
    g.setLineDash([]);
  };
  if (d.sel?.path && !xf) ants(d.sel.path);
  drawGesture(ants);
  g.lineWidth = lw;
  g.strokeStyle = "rgba(255,255,255,0.18)";
  g.strokeRect(0, 0, d.w, d.h);
  if (xf) drawXf(g, xf, v.zoom);
  g.restore();
  if (textBox) placeTextBox();
  if (d.sel && !d.sel.path && !xf && !quick) {
    if (v.rot) {
      // a rotated view: the outline in document space
      if (!rotEdge || rotEdge.sel !== d.sel) rotEdge = { sel: d.sel, c: maskEdge(d.sel.mask) };
      g.save();
      g.translate(v.x, v.y);
      g.rotate(v.rot);
      g.scale(v.zoom, v.zoom);
      g.imageSmoothingEnabled = false;
      g.drawImage(rotEdge.c, 0, 0);
      g.restore();
    } else {
      const e = selectionEdge(d, v, cw, ch);
      if (e) g.drawImage(e.c, e.x, e.y);
    }
  }
  drawScreenOverlays(d, v, cw, ch);
  // brush outline (at the press point while Alt+right-drag resizes it)
  const at = gest?.kind === "resize" ? toScreen(gest.start) : mouse;
  if (at && sized(tool) && !spaceDown && !xf) {
    const b = B();
    const r = Math.max(1, (b.size / 2) * v.zoom);
    const outline = (rr: number, col: string) => {
      g.beginPath();
      g.ellipse(at[0], at[1], rr, Math.max(1, rr * (b.roundness / 100)), (b.angle * Math.PI) / 180 + (v.rot ?? 0), 0, Math.PI * 2);
      g.strokeStyle = col;
      g.stroke();
    };
    g.lineWidth = 1;
    if (tool === "clone" && altDown && !gest) cloneTarget(at[0], at[1], r);
    else {
      outline(r, "rgba(0,0,0,0.7)");
      outline(r + 1, "rgba(255,255,255,0.8)");
      if (gest?.kind === "resize" && b.hardness < 100) outline(Math.max(1, r * (b.hardness / 100)), "rgba(255,255,255,0.45)");
      if (r < 4) cross(at[0], at[1], 6);
    }
    // clone source follows the brush
    if (tool === "clone" && cloneSrc && !(altDown && !gest)) {
      const off = gest?.off ?? (O.cloneAligned ? cloneOff : null);
      const here = toDocXY(at as [number, number]);
      const src = off ? toScreen([here[0] + off[0], here[1] + off[1]]) : toScreen(cloneSrc);
      cross(src[0], src[1], 8);
    }
  }
  drawNavigator();
  for (const it of views2) if (it.d === d) paintView2(it);
  infoEl.textContent = `${d.w}×${d.h} · ${d.mode === "lab" ? "Lab" : d.mode.toUpperCase()}/${d.depth} · ${fmtBytes(d.memory())} · ${Math.round(v.zoom * 100)}%${v.rot ? ` · ${Math.round((v.rot * 180) / Math.PI)}°` : ""}${mouse ? ` · ${Math.floor(toDocXY(mouse)[0])}, ${Math.floor(toDocXY(mouse)[1])}` : ""}`;
}
const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
/** Clone stamp with Alt held: a target where the source will be set (circle of the brush size and a cross). */
function cloneTarget(x: number, y: number, r: number) {
  for (const [col, w] of [["rgba(0,0,0,0.75)", 3], ["#fff", 1.25]] as const) {
    g.lineWidth = w;
    g.strokeStyle = col;
    g.beginPath();
    g.arc(x, y, Math.max(6, r), 0, Math.PI * 2);
    const s = Math.max(10, r * 0.55);
    g.moveTo(x - s, y);
    g.lineTo(x + s, y);
    g.moveTo(x, y - s);
    g.lineTo(x, y + s);
    g.stroke();
  }
  g.lineWidth = 1;
}
function cross(x: number, y: number, s: number) {
  g.lineWidth = 1;
  for (const [col, o] of [["rgba(0,0,0,0.8)", 1], ["#fff", 0]] as const) {
    g.strokeStyle = col;
    g.beginPath();
    g.moveTo(x - s + o, y + o);
    g.lineTo(x + s + o, y + o);
    g.moveTo(x + o, y - s + o);
    g.lineTo(x + o, y + s + o);
    g.stroke();
  }
}

/**
 * Outline of a mask selection (magic wand, combined or inverted) in screen pixels, so it stays one pixel wide at
 * any zoom. Computed for the visible part plus a pixel, so no edge is drawn where the view cuts the selection.
 */
let edgeCache: { sel: unknown; key: string; c: HTMLCanvasElement; x: number; y: number } | null = null;
let rotEdge: { sel: unknown; c: HTMLCanvasElement } | null = null;
function selectionEdge(d: PaintDoc, v: { zoom: number; x: number; y: number }, cw: number, ch: number) {
  const x0 = Math.max(Math.floor(v.x), -1),
    y0 = Math.max(Math.floor(v.y), -1);
  const x1 = Math.min(Math.ceil(v.x + d.w * v.zoom), cw + 1),
    y1 = Math.min(Math.ceil(v.y + d.h * v.zoom), ch + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  const key = `${v.x}|${v.y}|${v.zoom}|${cw}|${ch}`;
  if (edgeCache && edgeCache.sel === d.sel && edgeCache.key === key) return edgeCache;
  const m = canvas(x1 - x0, y1 - y0);
  const mx = ctx2d(m);
  mx.imageSmoothingEnabled = v.zoom < 1;
  mx.drawImage(d.sel!.mask, v.x - x0, v.y - y0, d.w * v.zoom, d.h * v.zoom);
  edgeCache = { sel: d.sel, key, c: maskEdge(m), x: x0, y: y0 };
  return edgeCache;
}

function toDocXY(m: [number, number]): [number, number] {
  if (altView) {
    const a = altView.v;
    return [(m[0] - a.x) / a.zoom, (m[1] - a.y) / a.zoom];
  }
  const v = view();
  const c = Math.cos(v.rot ?? 0),
    s = Math.sin(v.rot ?? 0);
  const dx = m[0] - v.x,
    dy = m[1] - v.y;
  return [(c * dx + s * dy) / v.zoom, (-s * dx + c * dy) / v.zoom];
}
setInterval(() => {
  if (active && doc?.sel?.path) {
    antsPhase = (antsPhase + 1) % 8;
    draw();
  }
}, 120);

/** After a change that the panels show (layers, undo state, tabs). */
function changed() {
  setDeep(doc?.depth === 16);
  syncPicker(doc, O.proofKind);
  draw();
  refreshLayerComps();
  refreshTimeline();
  refreshTextStyles();
  renderLayers();
  renderTabs();
  if (insertBtn) insertBtn.lastElementChild!.textContent = sendLabel();
  undoBtn.disabled = !doc?.canUndo;
  redoBtn.disabled = !doc?.canRedo;
}

// ------------------------------------------------------------ rulers, guides, grid, snapping, view modes

const RULER = 18;
const snapOn = () => O.snap && !!doc;

/** Lines things snap to: the document's edges and centre, guides, the grid (when shown). */
function snapLines(axis: "x" | "y"): number[] {
  const d = doc!;
  const size = axis === "x" ? d.w : d.h;
  const out = [0, size / 2, size, ...(O.showGuides ? (axis === "x" ? d.guides.v : d.guides.h) : [])];
  if (O.showGrid && O.gridSize > 1) for (let v = O.gridSize; v < size; v += O.gridSize) out.push(v);
  for (const l of d.layers) if (l.board) out.push(axis === "x" ? l.board[0] : l.board[1], axis === "x" ? l.board[0] + l.board[2] : l.board[1] + l.board[3]);
  return out;
}
function snapVal(vals: number[], lines: number[], tol: number): number {
  let best = 0,
    bd = tol;
  for (const v of vals)
    for (const l of lines) {
      const dd = Math.abs(l - v);
      if (dd < bd) {
        bd = dd;
        best = l - v;
      }
    }
  return best;
}
/** A moved box's offset, pulled onto nearby lines (its edges or centre). */
function snapBox(b: [number, number, number, number], dx: number, dy: number): [number, number] {
  const tol = 7 / view().zoom;
  const x = b[0] + dx,
    y = b[1] + dy;
  return [dx + snapVal([x, x + b[2] / 2, x + b[2]], snapLines("x"), tol), dy + snapVal([y, y + b[3] / 2, y + b[3]], snapLines("y"), tol)];
}
/** A point pulled onto nearby lines. */
function snapPt(p: [number, number]): [number, number] {
  if (!snapOn()) return p;
  const tol = 7 / view().zoom;
  return [p[0] + snapVal([p[0]], snapLines("x"), tol), p[1] + snapVal([p[1]], snapLines("y"), tol)];
}

/** Guide under a stage point (with a few pixels of slack), or null. */
function guideAt(m: [number, number]): { axis: "v" | "h"; i: number } | null {
  const d = doc;
  if (!d || !O.showGuides || O.lockGuides) return null;
  const p = toDocXY(m);
  const tol = 4 / view().zoom;
  const vi = d.guides.v.findIndex((x) => Math.abs(x - p[0]) < tol);
  if (vi >= 0) return { axis: "v", i: vi };
  const hi = d.guides.h.findIndex((y) => Math.abs(y - p[1]) < tol);
  return hi >= 0 ? { axis: "h", i: hi } : null;
}

let viewCache: { key: string; gen: number; c: HTMLCanvasElement } | null = null;
const proofOpts = (d: PaintDoc): ProofOpts => ({ proof: O.proof, kind: O.proofKind, paper: O.proofPaper, gamut: O.gamut, ink: d.mode === "rgb" ? -1 : inkShow });
/** What the stage shows: the picture, one mask (Alt+click), or only some colour channels, or a CMYK proof. */
function viewImage(d: PaintDoc, c: HTMLCanvasElement): HTMLCanvasElement {
  const l = d.layer();
  if (maskView && l?.mask) return preview?.mask && preview.id === l.id ? preview.canvas : l.mask;
  const only = d.mode === "rgb" && !chanShow.every(Boolean);
  const po = proofOpts(d);
  if (!only && !needsColorView(d, po)) return c;
  const key = `${c.width}x${c.height}|${chanShow}|${JSON.stringify(po)}|${d.profile}|${d.mode}|${d.press}`;
  const vc = viewCache?.key === key ? viewCache : null;
  if (vc?.gen === compGen) return vc.c;
  // during a stroke only the part of the picture that changed is converted again
  const part = vc && vc.gen === compGen - 1 && compPart ? compPart : null;
  const [px0, py0, pw, ph] = part ?? [0, 0, c.width, c.height];
  const img = c.getContext("2d", { willReadFrequently: true })!.getImageData(px0, py0, pw, ph);
  const px = img.data;
  const n = chanShow.filter(Boolean).length;
  if (only)
    for (let i = 0; i < px.length; i += 4) {
      if (n === 1) {
        const k = chanShow.indexOf(true);
        px[i] = px[i + 1] = px[i + 2] = px[i + k];
      } else for (let k = 0; k < 3; k++) if (!chanShow[k]) px[i + k] = 0;
    }
  // the document's profile, a proof, the gamut warning, one CMYK or Lab channel
  colorView(d, px, po);
  const out = part ? vc!.c : memCanvas(c.width, c.height);
  ctx2d(out).putImageData(img, px0, py0);
  viewCache = { key, gen: compGen, c: out };
  return out;
}

/** Red overlay where a grey canvas is black (quick mask, an alpha channel being edited). */
function rubylith(m: HTMLCanvasElement): HTMLCanvasElement {
  const o = canvas(m.width, m.height);
  const x = ctx2d(o);
  x.fillStyle = "rgba(255,0,0,0.5)";
  x.fillRect(0, 0, o.width, o.height);
  x.globalCompositeOperation = "destination-out";
  x.drawImage(maskAlpha(m), 0, 0);
  return o;
}

/** Drawn over the picture in document space: quick mask, channel, grid, guides, artboards, paths. */
function drawOverlays(d: PaintDoc, zoom: number) {
  const lw = 1 / zoom;
  if (textLive) g.drawImage(textLive, 0, 0);
  if (textEdit?.box) {
    g.lineWidth = lw;
    g.strokeStyle = "rgba(45,140,235,0.7)";
    g.setLineDash([4 * lw, 3 * lw]);
    g.strokeRect(textEdit.x, textEdit.y, textEdit.box[0], textEdit.box[1]);
    g.setLineDash([]);
  }
  if (quick) g.drawImage(rubylith(preview?.id === QUICK ? preview.canvas : quick), 0, 0);
  const ch = chanEdit ? d.channels.find((x) => x.id === chanEdit) : null;
  if (ch) g.drawImage(rubylith(preview?.id === CHAN ? preview.canvas : ch.canvas), 0, 0);
  if (O.showGrid && O.gridSize > 1 && O.gridSize * zoom >= 4) {
    g.lineWidth = lw;
    g.strokeStyle = "rgba(128,128,128,0.35)";
    g.beginPath();
    for (let x = O.gridSize; x < d.w; x += O.gridSize) {
      g.moveTo(x, 0);
      g.lineTo(x, d.h);
    }
    for (let y = O.gridSize; y < d.h; y += O.gridSize) {
      g.moveTo(0, y);
      g.lineTo(d.w, y);
    }
    g.stroke();
  }
  for (const l of d.layers) {
    if (!l.board || !d.shown(l)) continue;
    const [x, y, w, hh] = l.board;
    g.lineWidth = lw;
    g.strokeStyle = l.id === d.active ? "#2d8ceb" : "rgba(255,255,255,0.4)";
    g.strokeRect(x, y, w, hh);
    g.fillStyle = "#bbb";
    g.font = `${11 / zoom}px sans-serif`;
    g.fillText(l.name, x, y - 4 / zoom);
  }
  if (O.showGuides) {
    g.lineWidth = lw;
    g.strokeStyle = "#00d5ff";
    g.beginPath();
    for (const x of d.guides.v) {
      g.moveTo(x, -1e5);
      g.lineTo(x, 1e5);
    }
    for (const y of d.guides.h) {
      g.moveTo(-1e5, y);
      g.lineTo(1e5, y);
    }
    g.stroke();
  }
  if (gest?.kind === "guide" && gest.guide) {
    g.lineWidth = lw;
    g.strokeStyle = "#00d5ff";
    g.setLineDash([4 * lw, 3 * lw]);
    g.beginPath();
    if (gest.guide.axis === "v") {
      g.moveTo(gest.cur[0], -1e5);
      g.lineTo(gest.cur[0], 1e5);
    } else {
      g.moveTo(-1e5, gest.cur[1]);
      g.lineTo(1e5, gest.cur[1]);
    }
    g.stroke();
    g.setLineDash([]);
  }
  drawPenOverlay(d, zoom);
}

/** Drawn in stage pixels: the rulers. */
function drawScreenOverlays(d: PaintDoc, v: { zoom: number; x: number; y: number; rot?: number }, cw: number, ch: number) {
  if (!O.rulers) return;
  g.fillStyle = "#242424";
  g.fillRect(0, 0, cw, RULER);
  g.fillRect(0, 0, RULER, ch);
  g.strokeStyle = "#3a3a3a";
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, RULER - 0.5);
  g.lineTo(cw, RULER - 0.5);
  g.moveTo(RULER - 0.5, 0);
  g.lineTo(RULER - 0.5, ch);
  g.stroke();
  if (v.rot) return;
  // a tick spacing that keeps labels apart
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  const step = steps.find((s) => s * v.zoom >= 50) ?? 10000;
  g.fillStyle = "#9a9a9a";
  g.strokeStyle = "#6a6a6a";
  g.font = "9px sans-serif";
  g.textBaseline = "top";
  g.beginPath();
  const x0 = Math.floor(-v.x / v.zoom / step) * step;
  for (let u = x0; u * v.zoom + v.x < cw; u += step / 5) {
    const sx = Math.round(u * v.zoom + v.x) + 0.5;
    if (sx < RULER) continue;
    const major = Math.abs(u / step - Math.round(u / step)) < 1e-6;
    g.moveTo(sx, major ? 0 : RULER - 5);
    g.lineTo(sx, RULER);
    if (major) g.fillText(String(Math.round(u)), sx + 2, 1);
  }
  const y0 = Math.floor(-v.y / v.zoom / step) * step;
  for (let u = y0; u * v.zoom + v.y < ch; u += step / 5) {
    const sy = Math.round(u * v.zoom + v.y) + 0.5;
    if (sy < RULER) continue;
    const major = Math.abs(u / step - Math.round(u / step)) < 1e-6;
    g.moveTo(major ? 0 : RULER - 5, sy);
    g.lineTo(RULER, sy);
    if (major) {
      g.save();
      g.translate(1, sy + 2);
      g.rotate(Math.PI / 2);
      g.fillText(String(Math.round(u)), 0, -9);
      g.restore();
    }
  }
  g.stroke();
  // where the pointer is
  if (mouse) {
    g.strokeStyle = "#2d8ceb";
    g.beginPath();
    g.moveTo(mouse[0] + 0.5, 0);
    g.lineTo(mouse[0] + 0.5, RULER);
    g.moveTo(0, mouse[1] + 0.5);
    g.lineTo(RULER, mouse[1] + 0.5);
    g.stroke();
  }
  g.fillStyle = "#242424";
  g.fillRect(0, 0, RULER, RULER);
  void d;
}

/** View → New guide. */
async function newGuideDialog() {
  const d = doc;
  if (!d) return;
  const axis = h("select", { class: "sel" }, h("option", { value: "v" }, t("pt.guideV")), h("option", { value: "h" }, t("pt.guideH"))) as HTMLSelectElement;
  const pos = h("input", { class: "inp sm", type: "number", value: Math.round(d.w / 2) }) as HTMLInputElement;
  const dl = dialog(t("pt.newGuide").replace(/…$/, ""), h("div", { class: "form" }, field(t("pt.orientation"), axis), field(t("ls.position"), h("div", { class: "form-row" }, pos, h("span", { class: "pt-hint" }, "px")))), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { dl.close(); addGuide(axis.value as "v" | "h", +pos.value || 0); } }, t("dlg.ok")),
  ]);
}
function addGuide(axis: "v" | "h", at: number) {
  const d = doc!;
  d.push(t("pt.newGuide").replace(/…$/, ""));
  d.guides = axis === "v" ? { ...d.guides, v: [...d.guides.v, at] } : { ...d.guides, h: [...d.guides.h, at] };
  O.showGuides = true;
  changed();
}

// ------------------------------------------------------------ gestures

interface Gesture {
  kind: "textbox" | "pan" | "stroke" | "clone" | "heal" | "retouch" | "resize" | "xform" | "marquee" | "lasso" | "move" | "shape" | "gradient" | "crop" | "guide" | "rotate" | "pen" | "path" | "quickSel" | "patch" | "magnetic" | "object";
  /** a guide being dragged (from a ruler: i = -1) */
  guide?: { axis: "v" | "h"; i: number };
  /** rotate view: the angle at the press */
  rot0?: number;
  /** brush strokes: the dab generator */
  engine?: StrokeEngine;
  /** retouch tools paint straight onto a copy of the layer */
  work?: HTMLCanvasElement;
  /** clone stamp: pixels it copies from and the source offset */
  src?: HTMLCanvasElement;
  off?: [number, number];
  /** smudge: the paint it carries */
  smudge?: HTMLCanvasElement;
  /** dual brush: where the second tip has been (the stroke shows only there) */
  dual?: HTMLCanvasElement;
  /** brush strokes: the layer with the stroke so far, and the part new dabs touched since it was last updated */
  view?: HTMLCanvasElement;
  dirty?: [number, number, number, number] | null;
  /** moving several layers: their canvases during the drag */
  many?: Map<string, HTMLCanvasElement>;
  /** Alt+right-drag: the brush size and hardness at the press */
  size0?: number;
  hard0?: number;
  /** free transform: the grabbed handle and the box at the press */
  handle?: Handle;
  g0?: XfSnap;
  start: [number, number];
  cur: [number, number];
  shift: boolean;
  alt: boolean;
  /** screen point at start (pan) and the view then */
  sx?: number;
  sy?: number;
  vx?: number;
  vy?: number;
  points?: [number, number][];
  stroke?: HTMLCanvasElement;
  last?: [number, number];
  /** move: lifted pixels and the layer without them */
  float?: HTMLCanvasElement;
  base?: HTMLCanvasElement;
  /** move without a selection: the layers that travel (a group's layers, or the picked ones) */
  ids?: string[];
  /** snapping: the moved pixels' box at the press */
  box?: [number, number, number, number] | null;
}
let gest: Gesture | null = null;
/** crop rectangle waiting for Apply */
let cropRect: [number, number, number, number] | null = null;
/** end of the last brush stroke (Shift-click draws a line from it) */
let lastStrokeEnd: [number, number] | null = null;

function rectOf(a: [number, number], b: [number, number], square = false): [number, number, number, number] {
  let w = b[0] - a[0],
    hh = b[1] - a[1];
  if (square) {
    const s = Math.max(Math.abs(w), Math.abs(hh));
    w = Math.sign(w || 1) * s;
    hh = Math.sign(hh || 1) * s;
  }
  return [Math.min(a[0], a[0] + w), Math.min(a[1], a[1] + hh), Math.abs(w), Math.abs(hh)];
}
/** A marquee drag with the options bar's style (free, fixed ratio or fixed size). */
function marqueeRect(a: [number, number], b: [number, number], square: boolean): [number, number, number, number] {
  if (O.mqStyle === "size") return [a[0], a[1], Math.max(1, O.mqW), Math.max(1, O.mqH)];
  if (O.mqStyle === "ratio") {
    const w = b[0] - a[0];
    const hh = ((Math.abs(w) * Math.max(0.01, O.mqH)) / Math.max(0.01, O.mqW)) * Math.sign(b[1] - a[1] || 1);
    return rectOf(a, [a[0] + w, a[1] + hh]);
  }
  return rectOf(a, b, square);
}
function constrain45(a: [number, number], b: [number, number]): [number, number] {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const len = Math.hypot(dx, dy);
  return [a[0] + Math.cos(ang) * len, a[1] + Math.sin(ang) * len];
}

function drawGesture(ants: (p: Path2D) => void) {
  const d = doc!;
  if (cropRect || gest?.kind === "crop") {
    const r = gest?.kind === "crop" ? clampRect(rectOf(gest.start, gest.cur, gest.shift)) : cropRect!;
    g.fillStyle = "rgba(0,0,0,0.55)";
    g.beginPath();
    g.rect(0, 0, d.w, d.h);
    g.rect(r[0], r[1], r[2], r[3]);
    g.fill("evenodd");
    const p = new Path2D();
    p.rect(r[0], r[1], r[2], r[3]);
    ants(p);
  }
  if (poly) {
    const p = new Path2D();
    p.moveTo(poly.pts[0][0], poly.pts[0][1]);
    for (const q of poly.pts.slice(1)) p.lineTo(q[0], q[1]);
    p.lineTo(poly.cur[0], poly.cur[1]);
    ants(p);
  }
  if (!gest) return;
  if (gest.kind === "textbox" && Math.hypot(gest.cur[0] - gest.start[0], gest.cur[1] - gest.start[1]) * view().zoom > 8) {
    const r = rectOf(gest.start, gest.cur);
    g.lineWidth = 1 / view().zoom;
    g.strokeStyle = "#2d8ceb";
    g.setLineDash([4 / view().zoom, 3 / view().zoom]);
    g.strokeRect(r[0], r[1], r[2], r[3]);
    g.setLineDash([]);
  }
  if (gest.kind === "object") {
    const r = rectOf(gest.start, gest.cur, gest.shift);
    const p = new Path2D();
    p.rect(r[0], r[1], r[2], r[3]);
    ants(p);
  }
  if (gest.kind === "patch" && d.sel?.path) {
    const p = new Path2D();
    p.addPath(d.sel.path, new DOMMatrix().translate(gest.cur[0] - gest.start[0], gest.cur[1] - gest.start[1]));
    ants(p);
  }
  if (gest.kind === "marquee") {
    const r = marqueeRect(gest.start, gest.cur, gest.shift && !d.sel);
    const p = new Path2D();
    if (tool === "ellipse") p.ellipse(r[0] + r[2] / 2, r[1] + r[3] / 2, r[2] / 2, r[3] / 2, 0, 0, Math.PI * 2);
    else p.rect(r[0], r[1], r[2], r[3]);
    ants(p);
  } else if (gest.kind === "lasso" && gest.points!.length > 1) {
    ants(polyPath(gest.points!));
  } else if (gest.kind === "shape") {
    drawShape(g, gest.start, gest.cur, gest.shift);
  } else if (gest.kind === "gradient") {
    g.lineWidth = 1.5 / view().zoom;
    g.strokeStyle = "#fff";
    g.beginPath();
    g.moveTo(...gest.start);
    g.lineTo(...gest.cur);
    g.stroke();
  }
}

function polyPath(pts: [number, number][]): Path2D {
  const p = new Path2D();
  p.moveTo(pts[0][0], pts[0][1]);
  for (const q of pts.slice(1)) p.lineTo(q[0], q[1]);
  p.closePath();
  return p;
}
function clampRect(r: [number, number, number, number]): [number, number, number, number] {
  const d = doc!;
  const x0 = Math.max(0, Math.round(r[0])),
    y0 = Math.max(0, Math.round(r[1]));
  const x1 = Math.min(d.w, Math.round(r[0] + r[2])),
    y1 = Math.min(d.h, Math.round(r[1] + r[3]));
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}

// ---------------------------------------------------------- what tools paint on

/** Tools paint grey: on a layer mask, the quick mask or an alpha channel. */
function greyTarget(): boolean {
  const d = doc;
  if (!d) return false;
  if (quick || chanEdit || labTarget()) return true;
  const l = d.layer();
  return !!l?.mask && (maskEdit || l.kind === "adjust");
}
/** Whether tools work on one Lab channel of the active pixel layer (as a grey picture). */
function labTarget(): boolean {
  const d = doc;
  if (!d || d.mode !== "lab" || inkShow < 0 || quick || chanEdit) return false;
  const l = d.layer();
  return !!l && isPixel(l) && !l.kind && !(l.mask && maskEdit);
}
let labCache: { src: HTMLCanvasElement; ink: number; profile: string; plane: HTMLCanvasElement } | null = null;
/** The active layer's Lab channel being edited, as a grey canvas (kept while the layer's pixels stay the same). */
function labPlaneNow(): HTMLCanvasElement {
  const d = doc!;
  const src = d.layer()!.canvas;
  if (!labCache || labCache.src !== src || labCache.ink !== inkShow || labCache.profile !== d.profile) labCache = { src, ink: inkShow, profile: d.profile, plane: labPlane(d, src, Math.min(2, inkShow)) };
  return labCache.plane;
}
const pseudoLayer = (id: string, c: HTMLCanvasElement): Layer => ({ id, name: "", canvas: c, visible: true, opacity: 1, blend: "source-over" });
/** What tools read and paint: the active layer, or its mask / the quick mask / an alpha channel as a layer. */
function tl(): Layer | undefined {
  const d = doc!;
  if (quick) return pseudoLayer(QUICK, quick);
  if (chanEdit) {
    const c = d.channels.find((x) => x.id === chanEdit);
    if (c) return pseudoLayer(CHAN, c.canvas);
  }
  if (labTarget()) return pseudoLayer(LABCH, labPlaneNow());
  const l = d.layer();
  if (l?.mask && (maskEdit || l.kind === "adjust")) return pseudoLayer(l.id, l.mask);
  return l;
}
function toGrey(hex: string) {
  const [r, gg, b] = rgbOf(hex);
  return `#${Math.round(r * 0.299 + gg * 0.587 + b * 0.114).toString(16).padStart(2, "0").repeat(3)}`;
}
/** A colour as tools use it on the current target (grey on masks and channels). */
const col = (hex: string) => (greyTarget() ? toGrey(hex) : hex);

/** The target if tools may change it now, or null after telling why. */
function paintable(): Layer | null {
  const d = doc;
  if (!d) return null;
  if (greyTarget() && !labTarget()) return tl() ?? null;
  const l = d.layer();
  if (!l) return null;
  if (l.kind) {
    toast(t("pt.notPixels"), "error");
    return null;
  }
  if (l.lockAll) {
    toast(t("pt.layerLocked"), "error");
    return null;
  }
  if (!d.shown(l)) {
    toast(t("pt.hiddenLayer"), "error");
    return null;
  }
  if (l.smart || liveVec(l)) {
    if (!confirm(t(l.smart ? "pt.rasterizeSmart" : "pt.rasterizeShape"))) return null;
    d.setProps(l.id, { smart: undefined, vec: undefined, vecFor: undefined }, true, t("pt.rasterizeLayer"));
    changed();
  }
  return labTarget() ? tl()! : d.layer()!;
}
/** The layer may be moved or transformed. */
function movable(): boolean {
  const l = doc?.layer();
  if (!l) return false;
  if (l.lockAll || l.lockPos) {
    toast(t("pt.layerLocked"), "error");
    return false;
  }
  return true;
}

/** Keeps the colour channels hidden in the Channels panel as they were (only shown ones are edited). */
function keepChannels(old: HTMLCanvasElement, c: HTMLCanvasElement): HTMLCanvasElement {
  // `readPx` numbers, so 16-bit layers keep their precision
  const a = readPix(old),
    b = readPix(c);
  for (let i = 0; i < b.data.length; i += 4) {
    for (let k = 0; k < 3; k++) if (!chanShow[k]) b.data[i + k] = a.data[i + k];
    if (!a.data[i + 3]) b.data[i + 3] = 0;
    else b.data[i + 3] = a.data[i + 3];
  }
  return pixCanvas(b);
}

/**
 * Shows pixels for the current target while a tool works (a layer, its mask, the quick mask, a channel). `part`: the
 * same canvas as before changed only there (x, y, w, h; null: not at all), so only that is sent and drawn again.
 */
function setPreview(c: HTMLCanvasElement | null, part?: Rect | null) {
  const tg = c && doc ? tl() : null;
  if (tg?.id === LABCH) return labPreview(c!);
  if (labPv.timer) clearTimeout(labPv.timer);
  labPv = { c: null, at: 0, timer: 0 };
  const mask = !!tg && greyTarget() && tg.id !== QUICK && tg.id !== CHAN;
  // what changed since the screen last took this canvas adds up until the next frame
  const same = !!tg && preview?.canvas === c && preview.id === tg.id && !!preview.mask === mask && !preview.many;
  preview = tg ? { id: tg.id, canvas: c!, mask, dirty: same && part !== undefined ? joinRect(preview!.dirty, part) : undefined } : null;
  // the layer's style is worked out again only around what changed (a stroke), not over the whole layer
  if (tg && c) {
    const l = doc!.layer(tg.id);
    const base = mask ? l?.mask : l?.canvas;
    if (same) {
      if (part !== null) fxTouch(c, part);
    } else if (part && base) fxDerive(c, base, part);
  }
  draw();
}
/** A Lab channel being changed shows on the layer (worked out at most every 120 ms: it is a whole-layer conversion). */
let labPv: { c: HTMLCanvasElement | null; at: number; timer: number } = { c: null, at: 0, timer: 0 };
function labPreview(c: HTMLCanvasElement) {
  labPv.c = c;
  const run = () => {
    labPv.timer = 0;
    labPv.at = performance.now();
    const d = doc;
    const l = d?.layer();
    if (!d || !l || !labTarget() || !labPv.c) return;
    preview = { id: l.id, canvas: labMerge(d, l.canvas, labPv.c, Math.min(2, inkShow), labPlaneNow()) };
    draw();
  };
  const wait = 120 - (performance.now() - labPv.at);
  if (wait <= 0) run();
  else if (!labPv.timer) labPv.timer = window.setTimeout(run, wait);
}

// ---------------------------------------------------------- brush engine

function hexAlpha(hex: string, a: number) {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
const pressureOf = (e: PointerEvent) => (e.pointerType === "pen" ? Math.max(0.05, e.pressure) : 1);

/**
 * The layer's pixels with `src` drawn on them. A layer with locked transparency keeps its alpha: paint lands only
 * on existing pixels, and the eraser paints the secondary colour instead.
 */
function paintOnto(layer: Layer, src: HTMLCanvasElement, alpha: number, op: GlobalCompositeOperation, lock = !!layer.lockAlpha): HTMLCanvasElement {
  const out = cloneCanvas(layer.canvas);
  const x = ctx2d(out);
  let s = src;
  if (greyTarget() && op === "destination-out") {
    // erasing a mask or channel paints the background colour
    s = cloneCanvas(src);
    const sx = ctx2d(s);
    sx.globalCompositeOperation = "source-in";
    sx.fillStyle = toGrey(O.color2);
    sx.fillRect(0, 0, s.width, s.height);
    op = "source-over";
    lock = false;
  }
  if (lock) {
    s = cloneCanvas(src);
    const sx = ctx2d(s);
    if (op === "destination-out") {
      sx.globalCompositeOperation = "source-in";
      sx.fillStyle = O.color2;
      sx.fillRect(0, 0, s.width, s.height);
      op = "source-over";
    }
    if (op === "source-over") op = "source-atop";
    else {
      sx.globalCompositeOperation = "destination-in";
      sx.drawImage(layer.canvas, 0, 0);
    }
  }
  x.globalAlpha = alpha;
  x.globalCompositeOperation = op;
  x.drawImage(s, 0, 0);
  return out;
}

function strokeOp(): GlobalCompositeOperation {
  if (tool === "eraser") return "destination-out";
  if (greyTarget()) return "source-over";
  if (tool === "colorReplace") return "color";
  if (tool === "clone") return "source-over";
  return B().blend;
}

/** The stroke through the brush's texture and dual tip (`at`: where the stroke canvas sits in the document). */
function shapedStroke(stroke: HTMLCanvasElement, at: [number, number] = [0, 0]): HTMLCanvasElement {
  const b = B();
  const pat = b.texture ? patterns.find((p) => p.id === b.texture) : null;
  const dual = gest?.dual;
  if (!pat && !(b.dualTip && dual)) return stroke;
  const s = cloneCanvas(stroke);
  const x = ctx2d(s);
  if (b.dualTip && dual) {
    x.globalCompositeOperation = "destination-in";
    x.drawImage(dual, -at[0], -at[1]);
  }
  if (pat && pat.canvas.width > 1) {
    // texture: the pattern's darks take paint away (depth: how much)
    const tex = canvas(s.width, s.height);
    const tx = ctx2d(tex);
    const pt = tx.createPattern(pat.canvas, "repeat")!;
    pt.setTransform(new DOMMatrix().translate(-at[0], -at[1]).scale((b.texScale ?? 100) / 100));
    tx.fillStyle = pt;
    tx.fillRect(0, 0, s.width, s.height);
    const img = tx.getImageData(0, 0, s.width, s.height);
    const dep = (b.texDepth ?? 60) / 100;
    for (let i = 0; i < img.data.length; i += 4) {
      const L = (img.data[i] * 0.299 + img.data[i + 1] * 0.587 + img.data[i + 2] * 0.114) / 255;
      img.data[i + 3] = 255 * (1 - dep + dep * L);
    }
    tx.putImageData(img, 0, 0);
    x.globalCompositeOperation = "destination-in";
    x.drawImage(tex, 0, 0);
  }
  return s;
}
/**
 * The active layer with the stroke in progress on it (also the committed result). `at`: the canvases are a piece
 * of the document starting there (the live view redoes only the part the latest dabs touched).
 */
function strokeResult(layer: Layer, stroke0: HTMLCanvasElement, at: [number, number] = [0, 0]): HTMLCanvasElement {
  const stroke = shapedStroke(stroke0, at);
  let s = stroke;
  if (doc!.sel) {
    s = cloneCanvas(stroke);
    const x = ctx2d(s);
    x.globalCompositeOperation = "destination-in";
    x.drawImage(doc!.sel.mask, -at[0], -at[1]);
  }
  return paintOnto(layer, s, B().opacity / 100, strokeOp(), !greyTarget() && (!!layer.lockAlpha || tool === "colorReplace"));
}

/** What the layer looks like with the gesture's stroke so far (in the rectangle `r` only, as a canvas its size). */
function strokeOutput(gs: Gesture, r?: [number, number, number, number]): HTMLCanvasElement {
  const layer0 = tl()!;
  if (gs.kind === "retouch") return gs.work!;
  const crop = (c: HTMLCanvasElement) => {
    if (!r) return c;
    const o = canvas(r[2], r[3], isDeep(c));
    ctx2d(o).drawImage(c, -r[0], -r[1]);
    return o;
  };
  const layer = r ? { ...layer0, canvas: crop(layer0.canvas) } : layer0;
  const stroke = crop(gs.stroke!);
  if (gs.kind === "heal") {
    const c = r ? layer.canvas : cloneCanvas(layer.canvas);
    const x = ctx2d(c);
    x.globalAlpha = 0.45;
    x.drawImage(stroke, 0, 0);
    return c;
  }
  return strokeResult(layer, stroke, r ? [r[0], r[1]] : [0, 0]);
}

function strokeDabs(gs: Gesture, dabs: Dab[]) {
  if (!dabs.length) return;
  const b = B();
  // the part of the document these dabs touch (the live view redraws only that)
  const spread = b.dualTip ? (b.size * (b.dualSize ?? 60)) / 100 + 2 : 0;
  for (const d of dabs) {
    const m = d.size * 0.75 + 3 + spread + (b.dualTip ? ((b.dualScatter ?? 50) / 100) * d.size : 0);
    const q = gs.dirty;
    gs.dirty = q ? [Math.min(q[0], d.x - m), Math.min(q[1], d.y - m), Math.max(q[2], d.x + m), Math.max(q[3], d.y + m)] : [d.x - m, d.y - m, d.x + m, d.y + m];
  }
  if (gs.kind === "stroke") {
    paintDabs(ctx2d(gs.stroke!), b, dabs, tool === "eraser" ? "#000000" : col(O.color), tool === "pencil", col(O.color2));
    if (b.dualTip) {
      gs.dual ??= canvas(doc!.w, doc!.h);
      const dx = ctx2d(gs.dual);
      const ds = Math.max(2, (b.size * (b.dualSize ?? 60)) / 100);
      const tip = tipCanvas(b.dualTip, ds, 80, "#000000");
      for (const d of dabs)
        for (let k = 0; k < 2; k++) {
          const sc = ((b.dualScatter ?? 50) / 100) * d.size;
          drawDab(dx, tip, { ...d, x: d.x + (Math.random() * 2 - 1) * sc, y: d.y + (Math.random() * 2 - 1) * sc, size: ds, alpha: 1, angle: Math.random() * Math.PI * 2, round: 1 });
        }
    }
  }
  else if (gs.kind === "heal") paintDabs(ctx2d(gs.stroke!), b, dabs.map((d) => ({ ...d, alpha: 1 })), "#ff3b30");
  else if (gs.kind === "clone") for (const d of dabs) cloneDab(gs, d);
  else if (gs.kind === "retouch") for (const d of dabs) retouchDab(gs, d);
}
/** the pen's tilt and twist at the last pointer event (for brushes with Tilt on) */
let penTilt: { angle: number; round: number } | null = null;
function feed(gs: Gesture, p: [number, number], pr: number) {
  let dabs = gs.engine!.to(p, pr);
  if (B().tilt && penTilt) dabs = dabs.map((d) => ({ ...d, angle: penTilt!.angle, round: Math.min(d.round, penTilt!.round) }));
  strokeDabs(gs, dabs);
}
function readTilt(e: PointerEvent) {
  if (e.pointerType !== "pen") return (penTilt = null);
  const tx = e.tiltX || 0,
    ty = e.tiltY || 0;
  const tilt = Math.min(1, Math.hypot(tx, ty) / 70);
  penTilt = { angle: e.twist ? (e.twist * Math.PI) / 180 : Math.atan2(ty, tx), round: Math.max(0.15, 1 - tilt * 0.85) };
}
/**
 * Shows the stroke so far. The layer-sized view is made once per stroke; after that only the rectangle the new dabs
 * touched is worked out again and drawn into it, so a stroke on a big picture stays quick.
 */
function showStroke(gs: Gesture) {
  const R = gs.dirty;
  gs.dirty = null;
  const d = doc!;
  // the part the new dabs touched (only that goes to the screen again)
  const box = R ? cutRect([R[0], R[1], R[2] - R[0], R[3] - R[1]], d.w, d.h) : null;
  if (gs.kind === "retouch") return setPreview(gs.work!, box);
  if (!gs.view) {
    gs.view = strokeOutput(gs);
    // the layer with only the first dabs' part changed
    return setPreview(gs.view, box ?? undefined);
  }
  if (box) {
    const part = strokeOutput(gs, box);
    const v = ctx2d(gs.view);
    v.clearRect(...box);
    v.drawImage(part, box[0], box[1]);
  }
  setPreview(gs.view, box);
}

/** Square around a dab that holds its tip at any angle. */
function dabBox(d: Dab, s = Math.ceil(d.size * 1.45) + 2): [number, number, number] {
  return [Math.round(d.x - s / 2), Math.round(d.y - s / 2), s];
}

/** Clone stamp: the source pixels under the tip, onto the stroke. */
function cloneDab(gs: Gesture, d: Dab) {
  const b = B();
  const [x0, y0, s] = dabBox(d);
  const tmp = scratchCanvas(0, s);
  const t = ctx2d(tmp);
  drawDab(t, tipCanvas(b.tip, b.size, b.hardness, "#000000"), { ...d, x: d.x - x0, y: d.y - y0 });
  t.globalCompositeOperation = "source-in";
  t.drawImage(gs.src!, -(x0 + gs.off![0]), -(y0 + gs.off![1]));
  t.globalCompositeOperation = "source-over";
  ctx2d(gs.stroke!).drawImage(tmp, x0, y0);
}

/** Blur / sharpen / smudge / dodge / burn / sponge: changes the working copy under one dab. */
function retouchDab(gs: Gesture, d: Dab) {
  const b = B();
  const work = gs.work!;
  const [x0, y0, s] = tool === "smudge" || tool === "mixer" ? dabBox(d, gs.smudge!.width) : dabBox(d);
  const q = gs.dirty;
  gs.dirty = q ? [Math.min(q[0], x0), Math.min(q[1], y0), Math.max(q[2], x0 + s), Math.max(q[3], y0 + s)] : [x0, y0, x0 + s, y0 + s];
  const k = tool === "blur" || tool === "sharpen" || tool === "smudge" ? O.strength / 100 : tool === "mixer" ? 0.35 + (O.mixWet / 100) * 0.65 : 1;
  const mask = scratchCanvas(0, s);
  const mx = ctx2d(mask);
  drawDab(mx, tipCanvas(b.tip, b.size, b.hardness, "#000000"), { ...d, x: d.x - x0, y: d.y - y0, alpha: d.alpha * k });
  if (doc!.sel) {
    mx.globalCompositeOperation = "destination-in";
    mx.drawImage(doc!.sel.mask, -x0, -y0);
    mx.globalCompositeOperation = "source-over";
  }
  let eff: HTMLCanvasElement;
  switch (tool) {
    case "blur":
      eff = regionBlur(work, x0, y0, s, Math.max(0.6, d.size * 0.07));
      break;
    case "sharpen":
      eff = sharpenCanvas(regionCopy(work, x0, y0, s), 45);
      break;
    case "smudge":
    case "mixer":
      eff = regionCopy(gs.smudge!, 0, 0, s);
      break;
    case "bgEraser":
      eff = bgEraseRegion(work, x0, y0, s, d);
      break;
    case "dodge":
    case "burn":
      eff = regionTone(work, x0, y0, s, tool === "dodge", O.range, (O.exposure / 100) * 0.25);
      break;
    default:
      eff = regionFilter(work, x0, y0, s, `saturate(${O.spongeMode === "saturate" ? 135 : 65}%)`);
  }
  blendIn(work, eff, mask, x0, y0);
  if (tool === "mixer") {
    // wet paint: picks up the canvas, and the reservoir reloads the brush colour
    const bx = ctx2d(gs.smudge!);
    bx.globalAlpha = (O.mixWet / 100) * 0.5;
    bx.drawImage(work, -x0, -y0);
    bx.globalAlpha = (O.mixLoad / 100) * 0.25;
    bx.fillStyle = col(O.color);
    bx.globalCompositeOperation = "source-atop";
    bx.fillRect(0, 0, gs.smudge!.width, gs.smudge!.height);
    bx.globalCompositeOperation = "source-over";
    bx.globalAlpha = 1;
  }
  if (tool === "smudge") {
    // the carried paint picks up what is under it
    const bx = ctx2d(gs.smudge!);
    bx.globalAlpha = 1 - O.strength / 100;
    bx.drawImage(work, -x0, -y0);
    bx.globalAlpha = 1;
  }
}

/** Starts a brush-tip stroke (brush, pencil, eraser, colour replace, clone, heal, retouch tools). */
function beginStroke(e: PointerEvent, p: [number, number], layer: Layer) {
  const d = doc!;
  const kind: Gesture["kind"] = tool === "clone" || tool === "healBrush" || tool === "historyBrush" ? "clone" : tool === "heal" || tool === "remove" ? "heal" : RETOUCH.has(tool) ? "retouch" : "stroke";
  const gs: Gesture = { start: p, cur: p, shift: e.shiftKey, alt: e.altKey, kind, engine: new StrokeEngine(B()) };
  if (kind !== "retouch") gs.stroke = canvas(d.w, d.h);
  if (kind === "clone" && tool === "historyBrush") {
    const past = d.pastCanvas(layer.id, histSrc ?? 0);
    if (!past) {
      toast(t("pt.histNoSource"), "error");
      return;
    }
    gs.src = past;
    gs.off = [0, 0];
  } else if (kind === "clone") {
    gs.src = O.cloneAll ? d.flatten() : cloneCanvas(layer.canvas);
    gs.off = O.cloneAligned && cloneOff ? cloneOff : [cloneSrc![0] - p[0], cloneSrc![1] - p[1]];
    cloneOff = gs.off;
  }
  if (kind === "retouch") {
    gs.work = cloneCanvas(layer.canvas);
    if (tool === "smudge" || tool === "mixer") {
      const s = Math.ceil(B().size * 1.45) + 2;
      gs.smudge = canvas(s, s);
      const sx = ctx2d(gs.smudge);
      sx.drawImage(layer.canvas, -Math.round(p[0] - s / 2), -Math.round(p[1] - s / 2));
      if (tool === "mixer") {
        sx.globalAlpha = O.mixLoad / 100;
        sx.fillStyle = col(O.color);
        sx.fillRect(0, 0, s, s);
        sx.globalAlpha = 1;
      }
    }
  }
  gest = gs;
  readTilt(e);
  const pr = pressureOf(e);
  if (e.shiftKey && lastStrokeEnd) {
    strokeDabs(gs, gs.engine!.to(lastStrokeEnd, pr));
    feed(gs, p, pr);
  } else feed(gs, p, pr);
  lastMoveAt = performance.now();
  showStroke(gs);
}

/** Puts new pixels on the target (`id`: a layer, or the quick mask / channel / mask the tools paint). */
function commitLayer(c: HTMLCanvasElement, id = tl()?.id ?? doc!.active) {
  const d = doc!;
  if (id === QUICK) {
    quick = c;
    d.touch();
    return;
  }
  if (id === CHAN) {
    d.push();
    d.channels = d.channels.map((x) => (x.id === chanEdit ? { ...x, canvas: c } : x));
    d.touch();
    return;
  }
  if (id === LABCH) {
    // one Lab channel changed: the layer's colours follow (the other two channels and alpha stay)
    const l = d.layer()!;
    if (labPv.timer) clearTimeout(labPv.timer);
    labPv = { c: null, at: 0, timer: 0 };
    d.push();
    d.layers[d.index()] = { ...l, canvas: labMerge(d, l.canvas, c, Math.min(2, inkShow), labPlaneNow()) };
    d.touch();
    return;
  }
  const l = d.layer(id)!;
  if (id === d.active && greyTarget() && l.mask) {
    d.setProps(id, { mask: c });
    return;
  }
  d.push();
  d.layers[d.index(id)] = { ...l, canvas: chanShow.every(Boolean) ? c : keepChannels(l.canvas, c) };
  d.touch();
}

function endStroke(gs: Gesture) {
  const d = doc!;
  const layer = tl()!;
  strokeDabs(gs, gs.engine!.finish());
  preview = null;
  if (gs.kind === "retouch") {
    let out = gs.work!;
    if (layer.lockAlpha && !greyTarget()) {
      out = cloneCanvas(out);
      const x = ctx2d(out);
      x.globalCompositeOperation = "destination-in";
      x.drawImage(layer.canvas, 0, 0);
    }
    commitLayer(out);
  } else if (gs.kind === "heal") {
    // the Remove tool takes what the stroke encloses, with a margin
    const st = tool === "remove" ? removeMask(gs.stroke!, B().size) : gs.stroke!;
    const hole = d.sel ? clipToSelection(d, st) : st;
    const b = maskBounds(hole);
    if (b) void healLayer(hole, b, healOpts(), false);
  } else if (tool === "healBrush") {
    const st = d.sel ? clipToSelection(d, gs.stroke!) : gs.stroke!;
    commitLayer(healBlend(layer.canvas, st, gs.src!, gs.off!, B().size, B().opacity / 100));
  } else if (gs.view) {
    // the live view already holds the result: bring in the last dabs and keep it
    showStroke(gs);
    preview = null;
    commitLayer(gs.view);
  } else commitLayer(strokeResult(layer, gs.stroke!));
  lastStrokeEnd = gs.engine!.pos;
}

// airbrush: paint builds up while the pointer rests
setInterval(() => {
  const gs = gest;
  if (!gs?.engine || !active || !B().airbrush || performance.now() - lastMoveAt < 45) return;
  strokeDabs(gs, gs.engine.again());
  showStroke(gs);
}, 50);

// ---------------------------------------------------------- shapes, text, gradient

function drawShape(x: CanvasRenderingContext2D, a: [number, number], b: [number, number], shift: boolean) {
  x.save();
  x.lineJoin = "round";
  x.lineCap = "round";
  if (O.shape === "line" || O.shape === "arrow") {
    const e = shift ? constrain45(a, b) : b;
    x.strokeStyle = O.color;
    x.fillStyle = O.color;
    x.lineWidth = O.strokeW;
    x.beginPath();
    x.moveTo(a[0], a[1]);
    x.lineTo(e[0], e[1]);
    x.stroke();
    if (O.shape === "arrow") {
      const ang = Math.atan2(e[1] - a[1], e[0] - a[0]);
      const L = Math.max(12, O.strokeW * 4);
      x.beginPath();
      x.moveTo(e[0] + Math.cos(ang) * O.strokeW * 0.5, e[1] + Math.sin(ang) * O.strokeW * 0.5);
      x.lineTo(e[0] - Math.cos(ang - 0.45) * L, e[1] - Math.sin(ang - 0.45) * L);
      x.lineTo(e[0] - Math.cos(ang + 0.45) * L, e[1] - Math.sin(ang + 0.45) * L);
      x.closePath();
      x.fill();
    }
  } else {
    const p = shapePath(rectOf(a, b, shift), O.shape);
    if (O.shapeFill || !O.shapeStroke) {
      x.fillStyle = O.color;
      x.fill(p);
    }
    if (O.shapeStroke) {
      x.strokeStyle = O.shapeFill ? O.color2 : O.color;
      x.lineWidth = O.strokeW;
      x.stroke(p);
    }
  }
  x.restore();
}

function shapePath(r: [number, number, number, number], kind: ShapeKind): Path2D {
  const p = new Path2D();
  const cx = r[0] + r[2] / 2,
    cy = r[1] + r[3] / 2;
  if (kind === "ellipse") p.ellipse(cx, cy, r[2] / 2, r[3] / 2, 0, 0, Math.PI * 2);
  else if (kind === "rrect") p.roundRect(r[0], r[1], r[2], r[3], Math.max(0, Math.min(O.radius, r[2] / 2, r[3] / 2)));
  else if (kind === "polygon" || kind === "star") {
    const n = Math.max(3, Math.round(O.sides)) * (kind === "star" ? 2 : 1);
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
      const k = kind === "star" && i % 2 ? O.starInner / 100 : 1;
      const x = cx + Math.cos(a) * (r[2] / 2) * k,
        y = cy + Math.sin(a) * (r[3] / 2) * k;
      i ? p.lineTo(x, y) : p.moveTo(x, y);
    }
    p.closePath();
  } else p.rect(r[0], r[1], r[2], r[3]);
  return p;
}

function commitShape(a: [number, number], b: [number, number], shift: boolean) {
  const d = doc!;
  if (O.shapeMode !== "pixels") {
    const subs = shapeSubs(a, b, shift);
    lastCmd = t("pt.tool.shape");
    if (O.shapeMode === "path") {
      const tg = pathTarget(true);
      tg?.save([...tg.subs, ...subs], true);
      return changed();
    }
    const line = O.shape === "line" || O.shape === "arrow";
    const vec: VecShape = {
      subs,
      fill: line ? (O.shape === "arrow" ? O.color : null) : O.shapeFill || !O.shapeStroke ? O.color : null,
      stroke: line ? O.color : O.shapeStroke ? (O.shapeFill ? O.color2 : O.color) : null,
      strokeW: O.strokeW,
    };
    const c = renderVec(vec, d.w, d.h);
    activePath = null;
    d.addLayer({ ...d.makeLayer(t("pt.shapeLayer"), c), vec, vecFor: c });
    return changed();
  }
  const c = canvas(d.w, d.h);
  drawShape(ctx2d(c), a, b, shift);
  clipToSelection(d, c);
  if (O.shapeLayer) {
    d.addLayer(d.makeLayer(t("pt.shapeLayer"), c));
  } else if (d.layer()) {
    commitLayer(paintOnto(d.layer()!, c, 1, "source-over"));
  }
  changed();
}

/** The gradient the tool draws: the picked one, or foreground to background (or to transparent). */
function toolGrad(): Grad {
  const g0 = O.grad ?? grad2(O.color, O.color2, O.gradTransparent);
  if (!greyTarget()) return g0;
  return { ...g0, stops: g0.stops.map((s2) => ({ ...s2, c: toGrey(s2.c) })) };
}
function commitGradient(a: [number, number], b: [number, number]) {
  const d = doc!;
  const tg = paintable();
  if (!tg) return;
  const c = canvas(d.w, d.h);
  const x = ctx2d(c);
  const G = toolGrad();
  const rev = O.gradReverse;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  let gr: CanvasGradient | null = null;
  if (O.gradType === "linear") gr = x.createLinearGradient(a[0], a[1], b[0], b[1]);
  else if (O.gradType === "radial") gr = x.createRadialGradient(a[0], a[1], 0, a[0], a[1], len);
  else if (O.gradType === "angle") gr = x.createConicGradient(Math.atan2(b[1] - a[1], b[0] - a[0]), a[0], a[1]);
  if (gr) addStops(gr, G, rev);
  else if (O.gradType === "reflected") {
    gr = x.createLinearGradient(2 * a[0] - b[0], 2 * a[1] - b[1], b[0], b[1]);
    // the gradient mirrored around the start point
    const half = <T extends { p: number }>(s2: T): T => ({ ...s2, p: 0.5 + s2.p / 2 });
    const mir = <T extends { p: number }>(s2: T): T => ({ ...s2, p: 0.5 - s2.p / 2 });
    addStops(gr, { stops: [...G.stops.map(mir), ...G.stops.map(half)], alpha: [...G.alpha.map(mir), ...G.alpha.map(half)] }, rev);
  }
  if (gr) {
    x.fillStyle = gr;
    x.fillRect(0, 0, d.w, d.h);
  } else {
    // diamond: distance along and across the drag direction
    const lut = gradLut(G, rev);
    const img = x.createImageData(d.w, d.h);
    const px = img.data;
    const ux = (b[0] - a[0]) / len,
      uy = (b[1] - a[1]) / len;
    for (let yy = 0; yy < d.h; yy++)
      for (let xx = 0; xx < d.w; xx++) {
        const dx = xx + 0.5 - a[0],
          dy = yy + 0.5 - a[1];
        const k = Math.round(Math.min(1, (Math.abs(dx * ux + dy * uy) + Math.abs(-dx * uy + dy * ux)) / len) * 255) * 4;
        const i = (yy * d.w + xx) * 4;
        px[i] = lut[k];
        px[i + 1] = lut[k + 1];
        px[i + 2] = lut[k + 2];
        px[i + 3] = lut[k + 3];
      }
    x.putImageData(img, 0, 0);
  }
  clipToSelection(d, c);
  lastCmd = t("pt.tool.gradient");
  commitLayer(paintOnto(tg, c, O.fillOpacity / 100, "source-over"));
  changed();
}
/** The gradient picker in the options bar: the current gradient, and the editor on click. */
function gradPicker(): HTMLElement {
  const b = h("button", { class: "pt-gradbtn", title: t("pt.editGradient"), style: `background:${gradCss(toolGrad())}` });
  b.addEventListener("click", () => {
    const r = b.getBoundingClientRect();
    const ed = gradEditor(O.grad ?? grad2(O.color, O.color2, O.gradTransparent), (g2) => {
      O.grad = g2;
      saveOpts();
      b.style.background = gradCss(g2);
    });
    const pop = h("div", { class: "pt-pop pt-gradpop", tabindex: -1 }, h("div", { class: "pt-pop-h" }, t("pt.editGradient")), ed, h("button", { class: "btn btn-sm", onclick: () => ((O.grad = null), saveOpts(), closePop(), buildOptions()) }, t("pt.gradFgBg")));
    showPop(pop, r.left, r.bottom + 4);
  });
  return b;
}

let textBox: HTMLTextAreaElement | null = null;
/**
 * The text being typed: the layer it edits (null = a new one), its anchor, paragraph box, path, warp, character
 * runs, the text's own style (`base`: what the options bar shows outside a selection) and the text before the last edit.
 */
let textEdit: {
  id: string | null;
  x: number;
  y: number;
  box: [number, number] | null;
  path: SubPath[] | null;
  pathStart: number;
  warp: TextWarp | null;
  indent: number;
  runs: Run[] | undefined;
  base: TextStyle;
  prev: string;
} | null = null;
/** the text as it will look, drawn over the picture while it is typed (character styles, path, warp) */
let textLive: HTMLCanvasElement | null = null;

/** Text styles (Window → Text Styles) read and set the options bar's settings. */
const textHost = {
  doc: () => doc,
  changed: () => changed(),
  now: () => textStyleNow(),
  apply: (st: Partial<TextStyle>) => textSet(() => loadTextStyle({ ...textStyleNow(), ...st })),
};
// a font with OpenType features or axes loads in the background: text drawn before then is drawn again
onFontFxReady(() => {
  for (const d of docs) {
    let any = false;
    d.layers = d.layers.map((l) => {
      const td = liveText(l);
      if (!td || !(td.features || td.axes || td.runs?.some((r) => r.st.features || r.st.axes))) return l;
      any = true;
      const c = renderText(td, d.w, d.h);
      return { ...l, canvas: c, textFor: c };
    });
    if (any) d.touch();
  }
  updateLive();
  changed();
});

/** The character settings of the options bar. */
function textStyleNow(): TextStyle {
  return {
    font: O.font,
    size: O.fontSize,
    weight: O.weight,
    italic: O.italic,
    underline: O.underline,
    strike: O.strike,
    caps: O.caps,
    color: O.color,
    align: O.align,
    leading: O.leading,
    tracking: O.tracking,
    hscale: O.hscale,
    vscale: O.vscale,
    outline: O.textOutline,
    outlineColor: O.outlineColor,
    smallCaps: O.smallCaps,
    noKerning: O.noKerning,
    baseline: O.baselineShift,
    script: O.script,
    features: O.features,
    axes: O.axes,
    vertical: O.vertical,
    hyphenate: O.hyphenate,
    indentLeft: O.indentLeft,
    indentRight: O.indentRight,
    spaceBefore: O.spaceBefore,
    spaceAfter: O.spaceAfter,
  };
}
/** Shows a text layer's settings in the options bar (as Photoshop does when a text layer is picked). */
function loadTextStyle(s: TextStyle) {
  Object.assign(O, {
    font: s.font,
    fontSize: s.size,
    weight: s.weight,
    italic: s.italic,
    underline: s.underline,
    strike: s.strike,
    caps: s.caps,
    color: s.color,
    align: s.align,
    leading: s.leading,
    tracking: s.tracking,
    hscale: s.hscale,
    vscale: s.vscale,
    textOutline: s.outline,
    outlineColor: s.outlineColor,
    smallCaps: !!s.smallCaps,
    noKerning: !!s.noKerning,
    baselineShift: s.baseline ?? 0,
    script: s.script ?? null,
    features: s.features,
    axes: s.axes,
    vertical: !!s.vertical,
    hyphenate: !!s.hyphenate,
    indentLeft: s.indentLeft ?? 0,
    indentRight: s.indentRight ?? 0,
    spaceBefore: s.spaceBefore ?? 0,
    spaceAfter: s.spaceAfter ?? 0,
  });
  renderColors();
}
const sameStyle = (a: TextStyle, b: TextStyle) => (Object.keys(a) as (keyof TextStyle)[]).every((k) => a[k] === b[k]);
const CHAR_KEYS = ["font", "size", "weight", "italic", "underline", "strike", "caps", "color", "tracking", "smallCaps", "baseline", "script", "outline", "outlineColor", "features", "axes"] as const;

/** The topmost editable text layer whose text covers `p`. */
function textLayerAt(p: [number, number]): Layer | undefined {
  const pad = 4 / view().zoom;
  return [...doc!.layers].reverse().find((l) => {
    const td = liveText(l);
    if (!doc!.shown(l) || !td) return false;
    const [x, y, w, hh] = textBounds(td);
    return p[0] >= x - pad && p[0] <= x + w + pad && p[1] >= y - pad && p[1] <= y + hh + pad;
  });
}

/** The text being typed as text data. */
function editData(): TextData | null {
  const te = textEdit;
  if (!te || !textBox) return null;
  return { ...te.base, text: textBox.value.replace(/\s+$/, ""), x: te.x, y: te.y, box: te.box, indent: te.indent, runs: te.runs, path: te.path, pathStart: te.pathStart, warp: te.warp };
}
/** Typing shows the canvas rendering (the box's own letters are hidden) when it has styled parts, a path or a warp. */
function updateLive() {
  const te = textEdit;
  const ta = textBox;
  if (!te || !ta || !doc) return;
  const ghost = !!(te.runs?.length || te.path || (te.warp && te.warp.style !== "none"));
  ta.classList.toggle("ghost", ghost);
  textLive = ghost ? renderText({ ...editData()!, text: ta.value }, doc.w, doc.h) : null;
  draw();
}

function startText(p: [number, number], box: [number, number] | null = null, path: SubPath[] | null = null) {
  finishText(true);
  const d = doc!;
  const hit = box || path ? undefined : textLayerAt(p);
  let x = p[0],
    y = p[1],
    value = "";
  let td: TextData | null = null;
  if (hit) {
    td = liveText(hit)!;
    loadTextStyle(td);
    ({ x, y } = td);
    value = td.text;
    d.active = hit.id;
    // the layer is hidden while its text is in the box
    preview = { id: hit.id, canvas: canvas(d.w, d.h) };
  }
  textEdit = {
    id: hit?.id ?? null,
    x,
    y,
    box: td?.box ?? box,
    path: td?.path ?? path,
    pathStart: td?.pathStart ?? 0,
    warp: td?.warp ?? null,
    indent: td?.indent ?? 0,
    runs: td?.runs ? [...td.runs] : undefined,
    base: td ? { ...textStyleNow() } : textStyleNow(),
    prev: value,
  };
  const ta = h("textarea", { class: "pt-text", spellcheck: false }) as HTMLTextAreaElement;
  ta.value = value;
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") finishText(false);
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) finishText(true);
  });
  ta.addEventListener("input", () => {
    if (textEdit) {
      textEdit.runs = shiftRuns(textEdit.runs, textEdit.prev, ta.value);
      textEdit.prev = ta.value;
    }
    placeTextBox();
    updateLive();
  });
  // a selection inside the box: the options bar shows (and changes) the selected characters
  ta.addEventListener("select", () => buildOptions());
  stage.append(ta);
  textBox = ta;
  placeTextBox();
  updateLive();
  changed();
  buildOptions();
  setTimeout(() => {
    ta.focus();
    if (value) ta.select();
  }, 0);
}
/** Puts the typing box over the text, styled as it will be drawn. */
function placeTextBox() {
  const ta = textBox;
  const te = textEdit;
  if (!ta || !te || !doc) return;
  const v = view();
  const st = { ...te.base, box: te.box };
  let at: [number, number] = [te.x, te.y];
  if (te.path?.length) {
    const wk = pathWalker(te.path);
    if (wk) {
      const q = wk.at(te.pathStart * wk.len);
      at = [q.x, q.y - te.base.size];
    }
  }
  const [sx, sy] = toScreen(at);
  Object.assign(ta.style, { left: `${sx}px`, top: `${sy}px` }, editorCss(st, v.zoom));
  if (v.rot) ta.style.transform = `${ta.style.transform} rotate(${v.rot}rad)`;
  const px = te.base.size * v.zoom;
  if (te.box) {
    ta.style.width = `${(te.box[0] * v.zoom) / (te.base.hscale / 100)}px`;
    ta.style.height = `${Math.max(te.box[1] * v.zoom, 10)}px`;
    return;
  }
  ta.style.width = "0px";
  ta.style.height = "0px";
  ta.style.width = `${Math.max(px * 1.5, ta.scrollWidth + px * 0.5)}px`;
  ta.style.height = `${ta.scrollHeight}px`;
}
function finishText(commit: boolean) {
  const ta = textBox,
    te = textEdit;
  if (!ta || !te) return;
  const td0 = editData()!;
  textBox = null;
  textEdit = null;
  textLive = null;
  ta.remove();
  if (te.id) preview = null;
  const text = td0.text;
  const d = doc;
  if (!d) return;
  if (!commit) return changed();
  const td: TextData = { ...td0, runs: te.runs?.filter((r) => r.s < text.length).map((r) => ({ ...r, e: Math.min(r.e, text.length) })) };
  if (!td.runs?.length) delete td.runs;
  if (te.id) {
    const l = d.layer(te.id);
    const old = liveText(l);
    if (!l || !old) return changed();
    if (!text) {
      d.removeLayer(l.id);
      return changed();
    }
    if (JSON.stringify(old) === JSON.stringify(td)) return changed();
    const c = renderText(td, d.w, d.h);
    lastCmd = t("pt.tool.text");
    d.push();
    // a layer still named after its text is renamed with it
    const title = (s: string) => s.split("\n")[0].slice(0, 24);
    d.layers[d.index(l.id)] = { ...l, canvas: c, text: td, textFor: c, name: title(old.text) === l.name ? title(text) : l.name };
    d.touch();
  } else if (text) {
    const c = renderText(td, d.w, d.h);
    lastCmd = t("pt.tool.text");
    d.addLayer({ ...d.makeLayer(text.split("\n")[0].slice(0, 24) || t("pt.textLayer"), c), text: td, textFor: c });
  }
  changed();
}
/** A text setting changed: the selected characters, the text being typed, or the picked text layer take it. */
function textOptsChanged() {
  saveOpts();
  const te = textEdit;
  if (textBox && te) {
    const s0 = textBox.selectionStart,
      e0 = textBox.selectionEnd;
    const now = textStyleNow();
    if (e0 > s0) {
      // only the selection changes: the difference becomes a run, the text's own style stays
      const patch: CharStyle = {};
      for (const k of CHAR_KEYS) if (now[k] !== te.base[k]) (patch as Record<string, unknown>)[k] = now[k];
      if (Object.keys(patch).length) te.runs = addRun(te.runs, s0, e0, patch);
      // the text-wide settings (leading, scale, alignment) still apply to the whole text
      te.base = { ...now, ...Object.fromEntries(CHAR_KEYS.map((k) => [k, te.base[k]])) } as TextStyle;
    } else te.base = now;
    placeTextBox();
    updateLive();
    return;
  }
  const d = doc;
  const l = d?.layer();
  const td = liveText(l);
  if (!d || !l || !td || tool !== "text") return;
  const nd: TextData = { ...td, ...textStyleNow() };
  if (sameStyle(td, nd)) return;
  const c = renderText(nd, d.w, d.h);
  lastCmd = t("pt.tool.text");
  d.push();
  d.layers[d.index(l.id)] = { ...l, canvas: c, text: nd, textFor: c };
  d.touch();
  changed();
}
/** Layer → Type → Warp text: a warp style for the text being typed or the picked text layer. */
function warpTextDialog() {
  const d = doc;
  if (!d) return;
  const l = d.layer();
  const td = textEdit ? null : liveText(l);
  if (!textEdit && !td) return toast(t("pt.warpNeedText"), "error");
  const orig = textEdit ? textEdit.warp : (td!.warp ?? null);
  const w: TextWarp = { ...(orig ?? { style: "arc", bend: 50, hdist: 0, vdist: 0 }) };
  const apply = (record: boolean) => {
    const wv = w.style === "none" ? null : { ...w };
    if (textEdit) {
      textEdit.warp = wv;
      updateLive();
      return;
    }
    const nd = { ...td!, warp: wv };
    const c = renderText(nd, d.w, d.h);
    if (record) {
      lastCmd = t("pt.warpText");
      d.setProps(l!.id, { text: td!, textFor: l!.canvas }, false);
      d.push();
    }
    d.layers[d.index(l!.id)] = { ...d.layer(l!.id)!, canvas: c, text: nd, textFor: c };
    d.touch();
    draw();
  };
  const origCanvas = l?.canvas;
  let ok = false;
  const dl = dialog(t("pt.warpText"), h("div", { class: "pt-adjbox" },
    field(t("ls.style"), select(WARP_STYLES.map((s2) => [s2, t(`pt.warp.${s2}` as I18nKey)]), w.style, (v) => ((w.style = v as WarpStyle), apply(false)))),
    slider(t("pt.warp.bend"), w.bend, -100, 100, (v) => ((w.bend = v), apply(false))),
    slider(t("pt.warp.hdist"), w.hdist, -100, 100, (v) => ((w.hdist = v), apply(false))),
    slider(t("pt.warp.vdist"), w.vdist, -100, 100, (v) => ((w.vdist = v), apply(false))),
  ), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { ok = true; dl.close(); if (!textEdit) { d.layers[d.index(l!.id)] = { ...d.layer(l!.id)!, canvas: origCanvas!, text: td!, textFor: origCanvas! }; apply(true); changed(); } } }, t("dlg.ok")),
  ], () => {
    if (ok) return;
    if (textEdit) {
      textEdit.warp = orig;
      updateLive();
    } else if (l && origCanvas) {
      d.layers[d.index(l.id)] = { ...d.layer(l.id)!, canvas: origCanvas, text: td!, textFor: origCanvas };
      draw();
    }
  });
  dl.el.classList.add("pt-fxdialog", "pt-adjdlg");
  dragByHeader(dl.el);
  apply(false);
}
/** A text layer moved by (dx, dy): its text moves (it stays editable). */
function moveText(l: Layer, dx: number, dy: number): Layer {
  const o = liveText(l)!;
  const td = { ...o, x: o.x + dx, y: o.y + dy, path: o.path ? mapSubs(o.path, (x, y) => [x + dx, y + dy]) : o.path };
  const c = renderText(td, doc!.w, doc!.h);
  return { ...l, canvas: c, text: td, textFor: c };
}

// ---------------------------------------------------------- healing brush, patch, content-aware move, red eye, background eraser

/** Background eraser dab: clears pixels close to the colour under the brush centre (sampled continuously). */
function bgEraseRegion(work: HTMLCanvasElement, x0: number, y0: number, s: number, d: Dab): HTMLCanvasElement {
  const out = regionCopy(work, x0, y0, s);
  const px = readPx(out);
  const cx = Math.min(s - 1, Math.max(0, Math.round(d.x - x0))),
    cy = Math.min(s - 1, Math.max(0, Math.round(d.y - y0)));
  const ci = (cy * s + cx) * 4;
  const sr = px[ci],
    sg = px[ci + 1],
    sb = px[ci + 2];
  const tol = Math.max(1, O.bgTolerance * 2.55);
  const [fr, fg, fb] = rgbOf(O.color);
  for (let i = 0; i < px.length; i += 4) {
    const dist = Math.max(Math.abs(px[i] - sr), Math.abs(px[i + 1] - sg), Math.abs(px[i + 2] - sb));
    if (O.bgProtect && Math.max(Math.abs(px[i] - fr), Math.abs(px[i + 1] - fg), Math.abs(px[i + 2] - fb)) < 24) continue;
    if (dist <= tol) px[i + 3] *= Math.min(1, Math.max(0, (dist - tol * 0.75) / (tol * 0.25)));
  }
  writePx(out, px, s, s);
  return out;
}

/**
 * Healing: `src` (aligned with `dest`) blended into `dest` through `mask` (alpha), keeping the source's texture
 * but taking the destination's colour and light (their low frequencies are swapped).
 */
function lowFreqBlend(dest: HTMLCanvasElement, src: HTMLCanvasElement, mask: HTMLCanvasElement, radius: number, opacity = 1): HTMLCanvasElement {
  const b = maskBounds(mask);
  if (!b) return dest;
  const R = Math.max(2, Math.round(radius));
  const x0 = Math.max(0, b[0] - R * 3),
    y0 = Math.max(0, b[1] - R * 3);
  const x1 = Math.min(dest.width, b[0] + b[2] + R * 3),
    y1 = Math.min(dest.height, b[1] + b[3] + R * 3);
  const w = x1 - x0,
    hh = y1 - y0;
  const crop = (c: HTMLCanvasElement) => {
    const o = canvas(w, hh);
    ctx2d(o).drawImage(c, -x0, -y0);
    return o;
  };
  const D = crop(dest),
    C = crop(src),
    M = crop(mask);
  const blurOf = (c: HTMLCanvasElement) => {
    const o = canvas(w, hh);
    const x = ctx2d(o);
    x.filter = `blur(${R / 2}px)`;
    x.drawImage(c, 0, 0);
    return o;
  };
  const rd = (c: HTMLCanvasElement) => readPx(c, 0, 0, w, hh);
  const dp = rd(D),
    cp = rd(C),
    ld = rd(blurOf(D)),
    lc = rd(blurOf(C)),
    mp = rd(M);
  for (let i = 0; i < dp.length; i += 4) {
    const a = (mp[i + 3] / 255) * opacity;
    if (a <= 0 || !cp[i + 3]) continue;
    for (let k = 0; k < 3; k++) {
      // the blurred colours are premultiplied by the canvas blur; divide by their alpha
      const lD = ld[i + 3] ? ld[i + k] : dp[i + k],
        lC = lc[i + 3] ? lc[i + k] : cp[i + k];
      const v = cp[i + k] + lD - lC;
      dp[i + k] = dp[i + k] * (1 - a) + v * a;
    }
    dp[i + 3] = Math.max(dp[i + 3], cp[i + 3] * a);
  }
  const out = cloneCanvas(dest);
  writePx(out, dp, w, hh, x0, y0);
  return out;
}
/** Healing brush: the cloned stroke healed into the layer. */
function healBlend(dest: HTMLCanvasElement, stroke: HTMLCanvasElement, src: HTMLCanvasElement, off: [number, number], size: number, opacity: number): HTMLCanvasElement {
  const al = canvas(dest.width, dest.height);
  ctx2d(al).drawImage(src, -off[0], -off[1]);
  return lowFreqBlend(dest, al, stroke, Math.max(3, size * 0.5), opacity);
}

/** Patch tool: the selection is replaced by what is `(dx, dy)` away, healed in. */
function applyPatch(dx: number, dy: number) {
  const d = doc!;
  const l = paintable();
  if (!l || !d.sel) return;
  const src = canvas(d.w, d.h);
  ctx2d(src).drawImage(l.canvas, -dx, -dy);
  const [, , bw, bh] = d.sel.bounds;
  const m = feather(d.sel.mask, 2);
  lastCmd = t("pt.tool.patch");
  if (O.patchMode === "content") {
    // content-aware: patch, then the edge band filled by the healer
    const patched = lowFreqBlend(l.canvas, src, m, Math.max(4, Math.min(bw, bh) * 0.25));
    const band = border(d.sel.mask, 3, 3);
    const bb = maskBounds(band);
    commitLayer((bb && heal(patched, band, bb)) || patched);
  } else commitLayer(lowFreqBlend(l.canvas, src, m, Math.max(4, Math.min(bw, bh) * 0.25)));
  changed();
}

/** Content-aware move: the selected pixels go to a new place and the hole is filled from around it. */
function applyContentMove(gs: Gesture, dx: number, dy: number) {
  const d = doc!;
  const l = d.layer()!;
  if (!d.sel) return;
  lastCmd = t("pt.tool.contentMove");
  const out = (O.cmMode === "move" && heal(l.canvas, d.sel.mask, d.sel.bounds)) || cloneCanvas(l.canvas);
  const f = cloneCanvas(gs.float!);
  const fx = ctx2d(f);
  fx.globalCompositeOperation = "destination-in";
  fx.drawImage(feather(d.sel.mask, 2), 0, 0);
  ctx2d(out).drawImage(f, dx, dy);
  d.push();
  d.layers[d.index()] = { ...l, canvas: out };
  const m = canvas(d.w, d.h);
  ctx2d(m).drawImage(d.sel.mask, dx, dy);
  d.select(m, null, "replace", false);
  d.touch();
}

/** Red eye: the red of the pupil under the click turned to a dark grey. */
function redEye(p: [number, number]) {
  const d = doc!;
  const l = paintable();
  if (!l) return;
  const R = Math.max(10, Math.round(70 / view().zoom));
  const x0 = Math.max(0, Math.floor(p[0] - R)),
    y0 = Math.max(0, Math.floor(p[1] - R));
  const w = Math.min(d.w, Math.ceil(p[0] + R)) - x0,
    hh = Math.min(d.h, Math.ceil(p[1] + R)) - y0;
  if (w < 2 || hh < 2) return;
  const c = cloneCanvas(l.canvas);
  const px = readPx(c, x0, y0, w, hh);
  const red = (i: number) => px[i] - (px[i + 1] + px[i + 2]) / 2 > 35 && px[i] > 55;
  // the red area connected to the click (or the nearest red pixel)
  let seed = -1,
    bd = Infinity;
  for (let yy = 0; yy < hh; yy++)
    for (let xx = 0; xx < w; xx++) {
      const i = (yy * w + xx) * 4;
      if (!red(i)) continue;
      const dd = (xx + x0 - p[0]) ** 2 + (yy + y0 - p[1]) ** 2;
      if (dd < bd) {
        bd = dd;
        seed = yy * w + xx;
      }
    }
  if (seed < 0) return toast(t("pt.noRedEye"), "error");
  const inR = new Uint8Array(w * hh);
  const st = [seed];
  inR[seed] = 1;
  while (st.length) {
    const q = st.pop()!;
    const qx = q % w,
      qy = (q / w) | 0;
    for (const [nx, ny] of [[qx + 1, qy], [qx - 1, qy], [qx, qy + 1], [qx, qy - 1]]) {
      if (nx < 0 || ny < 0 || nx >= w || ny >= hh) continue;
      const n = ny * w + nx;
      if (inR[n] || !red(n * 4)) continue;
      inR[n] = 1;
      st.push(n);
    }
  }
  const dark = 1 - (O.redEyeDarken / 100) * 0.7;
  for (let i = 0; i < inR.length; i++) {
    if (!inR[i]) continue;
    const k = i * 4;
    const v = ((px[k + 1] + px[k + 2]) / 2) * dark;
    const amt = Math.min(1, (px[k] - (px[k + 1] + px[k + 2]) / 2) / 60) * (0.5 + O.redEyePupil / 200);
    px[k] = px[k] * (1 - amt) + v * amt;
    px[k + 1] = px[k + 1] * (1 - amt * 0.3) + v * amt * 0.3;
    px[k + 2] = px[k + 2] * (1 - amt * 0.3) + v * amt * 0.3;
  }
  writePx(c, px, w, hh, x0, y0);
  lastCmd = t("pt.tool.redEye");
  commitLayer(c);
  changed();
}

// ---------------------------------------------------------- quick selection, object selection, magnetic lasso

let qs: { px: Uint8ClampedArray; mask: Uint8Array; sub: boolean; last: [number, number] } | null = null;
const selSource = () => {
  const d = doc!;
  const l = d.layer();
  return O.sampleAll || !isPixel(l) ? d.flatten() : l!.canvas;
};
function startQuickSel(e: PointerEvent, p: [number, number]) {
  const d = doc!;
  const src = selSource();
  const px = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, d.w, d.h).data;
  const mask = new Uint8Array(d.w * d.h);
  const fresh = !d.sel || (!e.shiftKey && !e.altKey && !qsKeep);
  if (!fresh && d.sel) {
    const sp = d.sel.mask.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, d.w, d.h).data;
    for (let i = 0; i < mask.length; i++) mask[i] = sp[i * 4 + 3] > 127 ? 1 : 0;
  }
  lastCmd = t("pt.tool.quickSel");
  d.push();
  qs = { px, mask, sub: e.altKey, last: p };
  gest = { start: p, cur: p, shift: e.shiftKey, alt: e.altKey, kind: "quickSel" };
  quickGrow(p);
}
/** quick selection adds to the selection it made (a click elsewhere with no modifier starts over only the first time) */
let qsKeep = false;
function quickGrow(p: [number, number]) {
  const d = doc!;
  const q = qs!;
  const { w, h: hh } = d;
  const r = Math.max(2, brushOf("quickSel").size / 2);
  const px = q.px;
  const cx = Math.round(p[0]),
    cy = Math.round(p[1]);
  // colour statistics under the brush
  let n = 0,
    mr = 0,
    mg = 0,
    mb = 0;
  const seeds: number[] = [];
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(hh - 1, Math.ceil(cy + r)); y++)
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
      const i = y * w + x;
      seeds.push(i);
      mr += px[i * 4];
      mg += px[i * 4 + 1];
      mb += px[i * 4 + 2];
      n++;
    }
  if (!n) return;
  mr /= n;
  mg /= n;
  mb /= n;
  let vv = 0;
  for (const i of seeds) vv += (px[i * 4] - mr) ** 2 + (px[i * 4 + 1] - mg) ** 2 + (px[i * 4 + 2] - mb) ** 2;
  const sd = Math.sqrt(vv / n / 3);
  const tol = Math.min(62, Math.max(16, sd * 2.2 + 16));
  const tol2 = tol * tol * 3;
  const step2 = (tol * 0.55) ** 2 * 3;
  const R = r * 8 + 90;
  const val = q.sub ? 0 : 1;
  const seen = new Set<number>();
  const st: number[] = [];
  for (const i of seeds) {
    q.mask[i] = val;
    seen.add(i);
    st.push(i);
  }
  const near = (i: number, j: number) => (px[i * 4] - px[j * 4]) ** 2 + (px[i * 4 + 1] - px[j * 4 + 1]) ** 2 + (px[i * 4 + 2] - px[j * 4 + 2]) ** 2;
  while (st.length) {
    const i = st.pop()!;
    const x = i % w,
      y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < hh - 1 ? i + w : -1]) {
      if (j < 0 || seen.has(j)) continue;
      const jx = j % w,
        jy = (j / w) | 0;
      if ((jx - cx) ** 2 + (jy - cy) ** 2 > R * R) continue;
      seen.add(j);
      const dm = (px[j * 4] - mr) ** 2 + (px[j * 4 + 1] - mg) ** 2 + (px[j * 4 + 2] - mb) ** 2;
      if (dm > tol2 || near(i, j) > step2) continue;
      q.mask[j] = val;
      st.push(j);
    }
  }
  const c = canvas(w, hh);
  const cx2 = ctx2d(c);
  const img = cx2.createImageData(w, hh);
  const u = new Uint32Array(img.data.buffer);
  for (let i = 0; i < q.mask.length; i++) if (q.mask[i]) u[i] = 0xff000000;
  cx2.putImageData(img, 0, 0);
  d.select(c, null, "replace", false);
  q.last = p;
  draw();
}
function endQuickSel() {
  const d = doc!;
  qs = null;
  qsKeep = true;
  if (d.sel) {
    // smoother edges: a light blur, then the edge made crisp again with a soft rim
    const m = canvas(d.w, d.h);
    const x = ctx2d(m);
    x.filter = "blur(1px)";
    x.drawImage(d.sel.mask, 0, 0);
    d.select(O.feather > 0 ? feather(m, O.feather) : m, null, "replace", false);
  }
  changed();
}

/** Object selection / Select Subject: the subject the model finds (inside `rect`, or in the whole picture). */
async function selectSubject(rect: [number, number, number, number] | null, op: "replace" | "add" | "subtract" = "replace") {
  const d = doc;
  if (!d) return;
  const flat = d.flatten();
  let r = rect ?? [0, 0, d.w, d.h];
  if (rect) {
    const px = Math.round(r[2] * 0.08),
      py = Math.round(r[3] * 0.08);
    r = clampRect([r[0] - px, r[1] - py, r[2] + px * 2, r[3] + py * 2]);
  }
  if (r[2] < 4 || r[3] < 4) return;
  const crop = canvas(r[2], r[3]);
  ctx2d(crop).drawImage(flat, -r[0], -r[1]);
  toast(t("pt.findingSubject"));
  let m: HTMLCanvasElement | null = null;
  try {
    m = await subjectMask(crop);
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  if (!m || doc !== d) return;
  const full = canvas(d.w, d.h);
  ctx2d(full).drawImage(m, r[0], r[1]);
  if (rect) {
    const g2 = ctx2d(full);
    g2.globalCompositeOperation = "destination-in";
    g2.fillRect(r[0], r[1], r[2], r[3]);
  }
  lastCmd = t(rect ? "pt.tool.objectSel" : "pt.selectSubject");
  d.select(full, null, op);
  changed();
}

/** Magnetic lasso in progress: the fixed outline, the live part to the pointer, and the edge strength map. */
let mag: { pts: [number, number][]; live: [number, number][]; grad: Float32Array; gmax: number; op: "replace" | "add" | "subtract" } | null = null;
function edgeMap(): { grad: Float32Array; gmax: number } {
  const d = doc!;
  const src = d.flatten();
  const px = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, d.w, d.h).data;
  const { w, h: hh } = d;
  const L = new Float32Array(w * hh);
  for (let i = 0; i < L.length; i++) L[i] = px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114;
  const grad = new Float32Array(w * hh);
  let gmax = 1;
  for (let y = 1; y < hh - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1];
      const gy = L[i + w - 1] + 2 * L[i + w] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - w] - L[i - w + 1];
      const v = Math.hypot(gx, gy);
      grad[i] = v;
      if (v > gmax) gmax = v;
    }
  return { grad, gmax: Math.min(gmax, 400) };
}
/** The cheapest path along strong edges from a to b (Dijkstra in a box around them). */
function liveWire(a: [number, number], b: [number, number]): [number, number][] {
  const d = doc!;
  const M = O.magWidth * 2 + 12;
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - M)),
    y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - M));
  const x1 = Math.min(d.w - 1, Math.ceil(Math.max(a[0], b[0]) + M)),
    y1 = Math.min(d.h - 1, Math.ceil(Math.max(a[1], b[1]) + M));
  const w = x1 - x0 + 1,
    hh = y1 - y0 + 1;
  if (w * hh > 160000 || w < 2 || hh < 2) return [b];
  const { grad, gmax } = mag!;
  const N = w * hh;
  const dist = new Float32Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const done = new Uint8Array(N);
  const heap: number[] = [];
  const hk: number[] = [];
  const push = (i: number, k: number) => {
    heap.push(i);
    hk.push(k);
    let c = heap.length - 1;
    while (c > 0) {
      const p2 = (c - 1) >> 1;
      if (hk[p2] <= hk[c]) break;
      [heap[p2], heap[c]] = [heap[c], heap[p2]];
      [hk[p2], hk[c]] = [hk[c], hk[p2]];
      c = p2;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const lh = heap.pop()!,
      lk = hk.pop()!;
    if (heap.length) {
      heap[0] = lh;
      hk[0] = lk;
      let c = 0;
      for (;;) {
        const l = c * 2 + 1,
          r = l + 1;
        let m = c;
        if (l < heap.length && hk[l] < hk[m]) m = l;
        if (r < heap.length && hk[r] < hk[m]) m = r;
        if (m === c) break;
        [heap[m], heap[c]] = [heap[c], heap[m]];
        [hk[m], hk[c]] = [hk[c], hk[m]];
        c = m;
      }
    }
    return top;
  };
  const ax = Math.round(a[0]) - x0,
    ay = Math.round(a[1]) - y0,
    bx = Math.round(b[0]) - x0,
    by = Math.round(b[1]) - y0;
  const si = ay * w + ax,
    ti = by * w + bx;
  dist[si] = 0;
  push(si, 0);
  while (heap.length) {
    const i = pop();
    if (done[i]) continue;
    done[i] = 1;
    if (i === ti) break;
    const x = i % w,
      y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx,
          ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= hh) continue;
        const n = ny * w + nx;
        if (done[n]) continue;
        const gv = Math.min(1, grad[(ny + y0) * d.w + nx + x0] / gmax);
        const cost = (1.02 - gv) * (dx && dy ? 1.414 : 1);
        const nd = dist[i] + cost;
        if (nd < dist[n]) {
          dist[n] = nd;
          prev[n] = i;
          push(n, nd);
        }
      }
  }
  const out: [number, number][] = [];
  let k = ti;
  while (k >= 0 && k !== si) {
    out.push([(k % w) + x0 + 0.5, ((k / w) | 0) + y0 + 0.5]);
    k = prev[k];
  }
  return out.reverse();
}
function magneticDown(p: [number, number], e: PointerEvent) {
  const d = doc!;
  if (!mag) {
    const em = edgeMap();
    mag = { pts: [p], live: [], ...em, op: e.shiftKey && d.sel ? "add" : e.altKey && d.sel ? "subtract" : "replace" };
    draw();
    return;
  }
  const s0 = mag.pts[0];
  if (mag.pts.length > 3 && Math.hypot(p[0] - s0[0], p[1] - s0[1]) * view().zoom < 10) return closeMagnetic();
  mag.pts.push(...mag.live);
  mag.live = [];
  if (!mag.pts.length || mag.pts[mag.pts.length - 1] !== p) mag.pts.push(p);
  draw();
}
function magneticMove(p: [number, number]) {
  if (!mag) return;
  const a = mag.pts[mag.pts.length - 1];
  mag.live = liveWire(a, p);
  // fix the outline every so often (Frequency), so long traces stay on the edge
  const z = view().zoom;
  let len = 0;
  for (let i = 1; i < mag.live.length; i++) len += Math.hypot(mag.live[i][0] - mag.live[i - 1][0], mag.live[i][1] - mag.live[i - 1][1]);
  if (len * z > 2400 / Math.max(5, O.magFreq)) {
    const keep = Math.floor(mag.live.length * 0.7);
    mag.pts.push(...mag.live.slice(0, keep));
    mag.live = mag.live.slice(keep);
  }
}
function closeMagnetic() {
  const m = mag;
  mag = null;
  if (!m) return;
  const pts = [...m.pts, ...m.live];
  if (pts.length < 3) return draw();
  lastCmd = t("pt.tool.magnetic");
  selectShape(polyPath(pts), m.op);
}

// ---------------------------------------------------------- pen, freeform pen, path and direct selection

interface PathTarget {
  subs: SubPath[];
  save: (subs: SubPath[], record: boolean) => void;
}
interface PenGest {
  tg: PathTarget;
  subs: SubPath[];
  subs0?: SubPath[];
  what: "handle" | "free" | "moveSubs" | "moveAnchors" | "dragHandle" | "marquee";
  sub?: number;
  i?: number;
  side?: "in" | "out";
  corner?: boolean;
}
/** the subpath the pen is adding anchors to */
let penSub: number | null = null;
/** anchors picked with the direct selection tool ("sub:index") and subpaths picked with the path selection tool */
let pathPick = new Set<string>();
let subPick = new Set<number>();
let penG: PenGest | null = null;

/** What the path tools edit: the active vector shape layer, or the path picked in the Paths panel (or the Work Path). */
function pathTarget(create: boolean): PathTarget | null {
  const d = doc!;
  const l = d.layer();
  if (liveVec(l) && !activePath) {
    const id = l!.id;
    return {
      subs: cloneSubs(liveVec(l)!.subs),
      save: (subs, rec) => {
        const v = liveVec(d.layer(id)) ?? liveVec(l)!;
        const nv = { ...v, subs };
        const c = renderVec(nv, d.w, d.h);
        d.setProps(id, { vec: nv, vecFor: c, canvas: c }, rec, lastCmd);
      },
    };
  }
  let p = d.paths.find((x) => x.id === activePath);
  if (!p && create) {
    if (O.penMode === "shape" && tool === "pen") {
      const vec: VecShape = { subs: [], fill: O.color, stroke: null, strokeW: O.strokeW };
      const c = canvas(d.w, d.h);
      d.addLayer({ ...d.makeLayer(t("pt.shapeLayer"), c), vec, vecFor: c });
      return pathTarget(false);
    }
    p = d.paths.find((x) => x.work);
    if (!p) {
      p = newPath(t("pt.workPath"), true);
      d.paths = [...d.paths, p];
    }
    activePath = p.id;
  }
  if (!p) return null;
  const pid = p.id;
  return {
    subs: cloneSubs(p.subs),
    save: (subs, rec) => {
      if (rec) d.push(lastCmd);
      d.paths = d.paths.map((x) => (x.id === pid ? { ...x, subs } : x));
      d.touch();
    },
  };
}
function reverseSub(sp: SubPath) {
  sp.pts.reverse();
  for (const n of sp.pts) [n.ix, n.iy, n.ox, n.oy] = [n.ox, n.oy, n.ix, n.iy];
}
function penDown(e: PointerEvent, p: [number, number]) {
  const z = view().zoom;
  const tol = 6 / z;
  const base = { start: p, cur: p, shift: e.shiftKey, alt: e.altKey, kind: "pen" as const };
  lastCmd = t(toolDef(tool).label);
  if (tool === "freePen") {
    const tg = pathTarget(true);
    if (!tg) return;
    gest = { ...base, points: [p] };
    penG = { tg, subs: tg.subs, what: "free" };
    return;
  }
  if (tool === "pen") {
    const tg = pathTarget(true);
    if (!tg) return;
    const subs = tg.subs;
    const cur = penSub !== null ? subs[penSub] : null;
    if (cur && !cur.closed && cur.pts.length) {
      const first = cur.pts[0];
      if (cur.pts.length >= 2 && Math.hypot(p[0] - first.x, p[1] - first.y) < tol) {
        cur.closed = true;
        tg.save(subs, true);
        gest = base;
        penG = { tg, subs, what: "handle", sub: penSub!, i: 0, corner: e.altKey };
        penSub = null;
        changed();
        return;
      }
      const last = cur.pts[cur.pts.length - 1];
      const q = snapPt(e.shiftKey ? constrain45([last.x, last.y], p) : p);
      cur.pts.push(node(q[0], q[1]));
      tg.save(subs, true);
      gest = base;
      penG = { tg, subs, what: "handle", sub: penSub!, i: cur.pts.length - 1, corner: e.altKey };
      changed();
      return;
    }
    const hit = hitPath(subs, p, tol, false);
    if (hit?.kind === "anchor") {
      const sp = subs[hit.sub];
      if (e.altKey) {
        // convert point: a corner (drag to pull out smooth handles)
        const n = sp.pts[hit.i];
        n.ix = n.ox = n.x;
        n.iy = n.oy = n.y;
        n.corner = true;
        tg.save(subs, true);
        gest = base;
        penG = { tg, subs, what: "handle", sub: hit.sub, i: hit.i, corner: false };
        return;
      }
      if (!sp.closed && (hit.i === sp.pts.length - 1 || hit.i === 0)) {
        if (hit.i === 0 && sp.pts.length > 1) {
          reverseSub(sp);
          tg.save(subs, true);
        }
        penSub = hit.sub;
        draw();
        return;
      }
      sp.pts.splice(hit.i, 1);
      if (!sp.pts.length) subs.splice(hit.sub, 1);
      tg.save(subs, true);
      changed();
      return;
    }
    if (hit?.kind === "segment") {
      const sp = subs[hit.sub];
      const a = sp.pts[hit.i],
        b = sp.pts[(hit.i + 1) % sp.pts.length];
      sp.pts.splice(hit.i + 1, 0, splitAt(a, b, hit.t));
      tg.save(subs, true);
      changed();
      return;
    }
    const q = snapPt(p);
    subs.push({ closed: false, pts: [node(q[0], q[1])] });
    penSub = subs.length - 1;
    tg.save(subs, true);
    gest = base;
    penG = { tg, subs, what: "handle", sub: penSub, i: 0, corner: e.altKey };
    changed();
    return;
  }
  const tg = pathTarget(false);
  if (!tg) {
    subPick.clear();
    pathPick.clear();
    return draw();
  }
  const subs = tg.subs;
  const hit = hitPath(subs, p, tol, tool === "directSelect");
  if (tool === "pathSelect") {
    let si = hit ? hit.sub : -1;
    if (si < 0) si = subs.findIndex((sp) => sp.closed && insidePath([sp], p));
    if (si < 0) {
      subPick.clear();
      gest = base;
      penG = { tg, subs, what: "marquee" };
      return draw();
    }
    if (e.shiftKey) subPick.add(si);
    else if (!subPick.has(si)) subPick = new Set([si]);
    doc!.push(lastCmd);
    if (e.altKey) {
      const add = [...subPick].map((i) => cloneSubs([subs[i]])[0]);
      subPick = new Set(add.map((_, k) => subs.length + k));
      subs.push(...add);
    }
    gest = base;
    penG = { tg, subs, subs0: cloneSubs(subs), what: "moveSubs" };
    return draw();
  }
  if (!hit) {
    if (!e.shiftKey) pathPick.clear();
    gest = base;
    penG = { tg, subs, what: "marquee" };
    return draw();
  }
  doc!.push(lastCmd);
  if (hit.kind === "anchor" || hit.kind === "segment") {
    const keys = hit.kind === "anchor" ? [`${hit.sub}:${hit.i}`] : [`${hit.sub}:${hit.i}`, `${hit.sub}:${(hit.i + 1) % subs[hit.sub].pts.length}`];
    if (e.shiftKey) keys.forEach((k) => (pathPick.has(k) ? pathPick.delete(k) : pathPick.add(k)));
    else if (!keys.every((k) => pathPick.has(k))) pathPick = new Set(keys);
    gest = base;
    penG = { tg, subs, subs0: cloneSubs(subs), what: "moveAnchors" };
  } else {
    pathPick = new Set([`${hit.sub}:${hit.i}`]);
    gest = base;
    penG = { tg, subs, what: "dragHandle", sub: hit.sub, i: hit.i, side: hit.kind, corner: e.altKey };
  }
  draw();
}
function penMove(gs: Gesture, p: [number, number]) {
  const pg = penG;
  if (!pg) return;
  const subs = pg.subs;
  const dx = p[0] - gs.start[0],
    dy = p[1] - gs.start[1];
  switch (pg.what) {
    case "handle": {
      const n = subs[pg.sub!]?.pts[pg.i!];
      if (!n || Math.hypot(dx, dy) * view().zoom < 3) return;
      n.ox = p[0];
      n.oy = p[1];
      n.corner = !!(pg.corner || gs.alt);
      if (!n.corner) {
        n.ix = 2 * n.x - p[0];
        n.iy = 2 * n.y - p[1];
      }
      break;
    }
    case "free":
      gs.points!.push(p);
      draw();
      return;
    case "moveSubs":
      for (const i of subPick) if (pg.subs0![i]) subs[i] = mapSubs([pg.subs0![i]], (x, y) => [x + dx, y + dy])[0];
      break;
    case "moveAnchors":
      for (const k of pathPick) {
        const [si, i] = k.split(":").map(Number);
        const o = pg.subs0![si]?.pts[i];
        const n = subs[si]?.pts[i];
        if (!o || !n) continue;
        Object.assign(n, { x: o.x + dx, y: o.y + dy, ix: o.ix + dx, iy: o.iy + dy, ox: o.ox + dx, oy: o.oy + dy });
      }
      break;
    case "dragHandle": {
      const n = subs[pg.sub!].pts[pg.i!];
      const out = pg.side === "out";
      if (out) {
        n.ox = p[0];
        n.oy = p[1];
      } else {
        n.ix = p[0];
        n.iy = p[1];
      }
      if (pg.corner || gs.alt) n.corner = true;
      if (!n.corner) {
        // a smooth point keeps its handles in line (the other one keeps its length)
        const [hx, hy] = out ? [n.ix, n.iy] : [n.ox, n.oy];
        const len = Math.hypot(hx - n.x, hy - n.y);
        const ang = Math.atan2(n.y - p[1], n.x - p[0]);
        const nx = n.x + Math.cos(ang) * len,
          ny = n.y + Math.sin(ang) * len;
        if (out) {
          n.ix = nx;
          n.iy = ny;
        } else {
          n.ox = nx;
          n.oy = ny;
        }
      }
      break;
    }
    case "marquee":
      draw();
      return;
  }
  pg.tg.save(subs, false);
  draw();
}
function penUp(gs: Gesture) {
  const pg = penG;
  penG = null;
  if (!pg) return;
  if (pg.what === "free") {
    const pts = gs.points!;
    if (pts.length < 2) return;
    const s0 = pts[0],
      s1 = pts[pts.length - 1];
    const closed = pts.length > 4 && Math.hypot(s1[0] - s0[0], s1[1] - s0[1]) * view().zoom < 12;
    pg.subs.push(smoothSub(pts, 2 / view().zoom + 0.8, closed));
    pg.tg.save(pg.subs, true);
  } else if (pg.what === "marquee") {
    const r = rectOf(gs.start, gs.cur);
    if (r[2] < 1 && r[3] < 1) return changed();
    pg.subs.forEach((sp, si) =>
      sp.pts.forEach((n, i) => {
        if (n.x >= r[0] && n.x <= r[0] + r[2] && n.y >= r[1] && n.y <= r[1] + r[3]) {
          if (tool === "pathSelect") subPick.add(si);
          else pathPick.add(`${si}:${i}`);
        }
      }),
    );
  } else pg.tg.save(pg.subs, false);
  changed();
  buildOptions();
}
/** Delete with a path tool: the picked anchors or subpaths. */
function deletePathParts(): boolean {
  const tg = doc && PATH_TOOLS.has(tool) ? pathTarget(false) : null;
  if (!tg) return false;
  const subs = tg.subs;
  if (tool === "pathSelect" && subPick.size) {
    lastCmd = t("pt.deletePath");
    tg.save(subs.filter((_, i) => !subPick.has(i)), true);
    subPick.clear();
  } else if (tool === "directSelect" && pathPick.size) {
    const out = subs.map((sp, si) => ({ ...sp, pts: sp.pts.filter((_, i) => !pathPick.has(`${si}:${i}`)) })).filter((sp) => sp.pts.length);
    lastCmd = t("pt.deleteAnchor");
    tg.save(out, true);
    pathPick.clear();
  } else return false;
  changed();
  return true;
}
function drawPenOverlay(d: PaintDoc, zoom: number) {
  const v = liveVec(d.layer());
  const path = d.paths.find((x) => x.id === activePath);
  const subs = path?.subs ?? (v && (PATH_TOOLS.has(tool) || tool === "shape") ? v.subs : null);
  if (subs && (PATH_TOOLS.has(tool) || path)) {
    let sel: Set<string> | null = null;
    if (tool === "directSelect") sel = pathPick;
    else if (tool === "pen") sel = new Set(penSub !== null && subs[penSub] ? [`${penSub}:${subs[penSub].pts.length - 1}`] : []);
    else if (tool === "pathSelect") sel = new Set([...subPick].flatMap((si) => (subs[si]?.pts ?? []).map((_, i) => `${si}:${i}`)));
    drawPathUI(g, subs, zoom, sel, tool !== "pathSelect");
    if (tool === "pen" && penSub !== null && subs[penSub] && !subs[penSub].closed && mouse && !gest) {
      const last = subs[penSub].pts[subs[penSub].pts.length - 1];
      const m = toDocXY(mouse);
      g.lineWidth = 1 / zoom;
      g.strokeStyle = "rgba(45,140,235,0.8)";
      g.beginPath();
      g.moveTo(last.x, last.y);
      g.bezierCurveTo(last.ox, last.oy, m[0], m[1], m[0], m[1]);
      g.stroke();
    }
  }
  if (gest?.kind === "pen" && penG?.what === "free" && gest.points && gest.points.length > 1) {
    g.lineWidth = 1.2 / zoom;
    g.strokeStyle = "#2d8ceb";
    g.beginPath();
    gest.points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.stroke();
  }
  if (gest?.kind === "pen" && penG?.what === "marquee") {
    const r = rectOf(gest.start, gest.cur);
    g.lineWidth = 1 / zoom;
    g.strokeStyle = "#2d8ceb";
    g.setLineDash([3 / zoom, 3 / zoom]);
    g.strokeRect(r[0], r[1], r[2], r[3]);
    g.setLineDash([]);
  }
  if (mag) {
    const pts = [...mag.pts, ...mag.live];
    g.lineWidth = 1.4 / zoom;
    g.strokeStyle = "#000";
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.stroke();
    g.strokeStyle = "#fff";
    g.setLineDash([4 / zoom, 4 / zoom]);
    g.stroke();
    g.setLineDash([]);
  }
}

/** The shape tool's shape as a path (shape layers and the path mode). */
function shapeSubs(a: [number, number], b: [number, number], shift: boolean): SubPath[] {
  if (O.shape === "line" || O.shape === "arrow") {
    const e = shift ? constrain45(a, b) : b;
    const out: SubPath[] = [polySub([a, e], false)];
    if (O.shape === "arrow") {
      const ang = Math.atan2(e[1] - a[1], e[0] - a[0]);
      const L = Math.max(12, O.strokeW * 4);
      out.push(polySub([[e[0] + Math.cos(ang) * O.strokeW * 0.5, e[1] + Math.sin(ang) * O.strokeW * 0.5], [e[0] - Math.cos(ang - 0.45) * L, e[1] - Math.sin(ang - 0.45) * L], [e[0] - Math.cos(ang + 0.45) * L, e[1] - Math.sin(ang + 0.45) * L]], true));
    }
    return out;
  }
  const r = rectOf(a, b, shift);
  if (O.shape === "rect") return [rectSub(r[0], r[1], r[2], r[3])];
  if (O.shape === "rrect") return [rectSub(r[0], r[1], r[2], r[3], O.radius)];
  if (O.shape === "ellipse") return [ellipseSub(r[0] + r[2] / 2, r[1] + r[3] / 2, r[2] / 2, r[3] / 2)];
  const n = Math.max(3, Math.round(O.sides)) * (O.shape === "star" ? 2 : 1);
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const an = -Math.PI / 2 + (i * Math.PI * 2) / n;
    const k = O.shape === "star" && i % 2 ? O.starInner / 100 : 1;
    pts.push([r[0] + r[2] / 2 + Math.cos(an) * (r[2] / 2) * k, r[1] + r[3] / 2 + Math.sin(an) * (r[3] / 2) * k]);
  }
  return [polySub(pts, true)];
}

// ---------------------------------------------------------- pointer input

function onDown(e: PointerEvent) {
  if (!doc) return;
  finishText(true);
  closePop();
  const d = doc;
  try {
    cv.setPointerCapture(e.pointerId);
  } catch {}
  const p = toDoc(e);
  const r = cvRect();
  const base = { start: p, cur: p, shift: e.shiftKey, alt: e.altKey };
  if (e.button === 1 || spaceDown || tool === "hand") {
    const v = view();
    gest = { ...base, kind: "pan", sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y };
    return;
  }
  // Alt+right-drag: brush size (left / right) and hardness (up / down)
  if (e.button === 2 && e.altKey && BRUSH_TOOLS.has(tool) && !xf) {
    suppressCtx = true;
    gest = { ...base, kind: "resize", sx: e.clientX, sy: e.clientY, size0: B().size, hard0: B().hardness };
    return;
  }
  if (e.button !== 0) return;
  // a guide pulled out of a ruler, or an existing guide dragged (move tool)
  const sm: [number, number] = [e.clientX - r.left, e.clientY - r.top];
  if (O.rulers && (sm[0] < RULER || sm[1] < RULER) && !(sm[0] < RULER && sm[1] < RULER)) {
    if (O.lockGuides) return;
    gest = { ...base, kind: "guide", guide: { axis: sm[1] < RULER ? "h" : "v", i: -1 } };
    O.showGuides = true;
    return;
  }
  const gh = tool === "move" || e.ctrlKey ? guideAt(sm) : null;
  if (gh && !xf) {
    gest = { ...base, kind: "guide", guide: gh };
    return;
  }
  // while the colour picker is open a click on the image takes its colour, whatever the tool
  if (pickerOpen()) {
    pick(p, false);
    return;
  }
  if (xf) {
    const hd = hitXf(xf, p, view().zoom, e.ctrlKey || e.metaKey);
    grabXf(xf, hd);
    gest = { ...base, kind: "xform", handle: hd, g0: snap(xf) };
    return;
  }
  lastCmd = t(toolDef(tool).label).replace(/…$/, "");
  if (BRUSH_TOOLS.has(tool)) {
    if (e.altKey && (tool === "brush" || tool === "pencil" || tool === "colorReplace")) return pick(p, false);
    if ((tool === "clone" || tool === "healBrush") && e.altKey) {
      cloneSrc = p;
      cloneOff = null;
      toast(t("pt.cloneSet"));
      draw();
      return;
    }
    if ((tool === "clone" || tool === "healBrush") && !cloneSrc) return toast(t("pt.cloneNeedSrc"), "error");
    const tgt = paintable();
    if (!tgt) return;
    beginStroke(e, p, tgt);
    return;
  }
  const layer = tl();
  if (PATH_TOOLS.has(tool)) return penDown(e, p);
  switch (tool) {
    case "rotateView":
      gest = { ...base, kind: "rotate", sx: e.clientX - r.left, sy: e.clientY - r.top, rot0: view().rot ?? 0 };
      return;
    case "quickSel":
      startQuickSel(e, p);
      return;
    case "objectSel":
    case "artboard":
      gest = { ...base, kind: "object", start: snapPt(p), cur: snapPt(p) };
      return;
    case "magnetic":
      magneticDown(p, e);
      return;
    case "redEye":
      redEye(p);
      return;
    case "patch":
    case "contentMove": {
      const inside = d.sel && d.sel.mask.getContext("2d", { willReadFrequently: true })!.getImageData(Math.floor(p[0]), Math.floor(p[1]), 1, 1).data[3] > 127;
      if (!inside) {
        gest = { ...base, kind: "lasso", points: [p] };
        return;
      }
      const l = paintable();
      if (!l) return;
      if (tool === "patch") {
        gest = { ...base, kind: "patch" };
        return;
      }
      gest = { ...base, kind: "move", float: clipToSelection(d, cloneCanvas(l.canvas)), base: cloneCanvas(l.canvas) };
      const bx = ctx2d(gest.base!);
      bx.globalCompositeOperation = "destination-out";
      bx.drawImage(d.sel!.mask, 0, 0);
      return;
    }
    case "zoom":
      zoomAt(e.altKey ? 1 / 1.5 : 1.5, e.clientX - r.left, e.clientY - r.top);
      return;
    case "eyedropper":
      pick(p, e.altKey);
      return;
    case "fill": {
      const layer = paintable();
      if (!layer) return;
      const m = O.sampleAll && !greyTarget() ? floodMaskDoc(d, p[0], p[1], O.tolerance, O.contiguous) : floodMask(layer.canvas, p[0], p[1], O.tolerance, O.contiguous);
      const c = canvas(d.w, d.h);
      const x = ctx2d(c);
      x.fillStyle = col(O.color);
      x.fillRect(0, 0, d.w, d.h);
      x.globalCompositeOperation = "destination-in";
      x.drawImage(m, 0, 0);
      clipToSelection(d, c);
      commitLayer(paintOnto(layer, c, O.fillOpacity / 100, "source-over"));
      changed();
      return;
    }
    case "magicEraser": {
      const layer = paintable();
      if (!layer) return;
      const m = clipToSelection(d, O.sampleAll ? floodMaskDoc(d, p[0], p[1], O.tolerance, O.contiguous) : floodMask(layer.canvas, p[0], p[1], O.tolerance, O.contiguous));
      commitLayer(paintOnto(layer, m, O.fillOpacity / 100, "destination-out"));
      changed();
      return;
    }
    case "wand": {
      let m = O.sampleAll || !isPixel(layer) ? floodMaskDoc(d, p[0], p[1], O.tolerance, O.contiguous) : floodMask(layer!.canvas, p[0], p[1], O.tolerance, O.contiguous);
      if (O.feather > 0) m = feather(m, O.feather);
      d.select(m, null, e.shiftKey ? "add" : e.altKey ? "subtract" : "replace");
      changed();
      return;
    }
    case "marquee":
    case "ellipse":
    case "crop":
      if (tool === "crop") cropRect = null;
      gest = { ...base, kind: tool === "crop" ? "crop" : "marquee" };
      return;
    case "lasso":
      gest = { ...base, kind: "lasso", points: [p] };
      return;
    case "polyLasso": {
      if (!poly) {
        poly = { pts: [p], cur: p, op: e.shiftKey && d.sel ? "add" : e.altKey && d.sel ? "subtract" : "replace" };
        draw();
        return;
      }
      const last = poly.pts[poly.pts.length - 1];
      const q = e.shiftKey ? constrain45(last, p) : p;
      const s0 = poly.pts[0];
      if (poly.pts.length >= 3 && Math.hypot(q[0] - s0[0], q[1] - s0[1]) * view().zoom < 9) return closePoly();
      poly.pts.push(q);
      draw();
      return;
    }
    case "shape":
      gest = { ...base, kind: "shape" };
      return;
    case "gradient":
      gest = { ...base, kind: "gradient" };
      return;
    case "text": {
      // a click on a path types along it; a drag draws a paragraph box
      const ap = d.paths.find((x) => x.id === activePath);
      const hp = ap ? hitPath(ap.subs, p, 6 / view().zoom, false) : null;
      if (ap && hp?.kind === "segment") {
        const sub = ap.subs[hp.sub];
        startText(p, null, [sub]);
        if (textEdit) textEdit.pathStart = 0;
        return;
      }
      gest = { ...base, kind: "textbox" };
      return;
    }
    case "move": {
      if (O.autoSelect && !d.sel) {
        const hit = layersAt(p)[0];
        if (hit && hit.id !== d.active) {
          d.active = hit.id;
          changed();
        }
      }
      const l = d.layer();
      if (!l || !movable()) return;
      gest = { ...base, kind: "move" };
      if (!d.sel || !isPixel(l) || greyTarget()) {
        gest.ids = moveSet();
        gest.box = unionBox(gest.ids);
        return;
      }
      if (d.sel) {
        // lift the selected pixels: the layer keeps a hole, the float moves
        gest.float = clipToSelection(d, cloneCanvas(l.canvas));
        gest.base = cloneCanvas(l.canvas);
        const bx = ctx2d(gest.base);
        bx.globalCompositeOperation = "destination-out";
        bx.drawImage(d.sel.mask, 0, 0);
      } else {
        gest.float = l.canvas;
        gest.base = canvas(d.w, d.h);
      }
      return;
    }
  }
}

/** Visible layers with a pixel at `p`, topmost first. */
function layersAt(p: [number, number]): Layer[] {
  const d = doc!;
  const x = Math.floor(p[0]),
    y = Math.floor(p[1]);
  if (x < 0 || y < 0 || x >= d.w || y >= d.h) return [];
  return [...d.layers].reverse().filter((l) => l.visible && l.opacity > 0 && l.canvas.getContext("2d", { willReadFrequently: true })!.getImageData(x, y, 1, 1).data[3] > 8);
}

function closePoly() {
  const pl = poly;
  poly = null;
  if (!pl || pl.pts.length < 3 || !doc) return draw();
  selectShape(polyPath(pl.pts), pl.op);
}

/** Selects a drawn shape (feathered when the options bar asks). */
function selectShape(p: Path2D, op: "replace" | "add" | "subtract") {
  let m = pathMask(p);
  let path: Path2D | null = p;
  if (O.feather > 0) {
    m = feather(m, O.feather);
    path = null;
  }
  doc!.select(m, path, op);
  changed();
}

/** The layers a move without a selection takes: the picked ones, a group's contents, or the active layer. */
function moveSet(): string[] {
  const d = doc!;
  const ids = picked.size > 1 ? [...picked] : [d.active];
  const out = new Set<string>();
  for (const id of ids) {
    const l = d.layer(id);
    if (!l || l.lockAll || l.lockPos) continue;
    out.add(id);
    if (l.kind === "group") for (const x of d.descendants(id)) if (!x.lockAll && !x.lockPos) out.add(x.id);
  }
  return [...out];
}
function unionBox(ids: string[]): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (const id of ids) {
    const l = doc!.layer(id);
    if (!l || l.kind) continue;
    const b = maskBounds(l.canvas);
    if (!b) continue;
    box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[0] + box[2], b[0] + b[2]) - Math.min(box[0], b[0]), Math.max(box[1] + box[3], b[1] + b[3]) - Math.min(box[1], b[1])] : b;
  }
  return box;
}
/** The move so far, snapped to guides and edges when snapping is on. */
function moveDelta(gs: Gesture): [number, number] {
  let dx = gs.cur[0] - gs.start[0],
    dy = gs.cur[1] - gs.start[1];
  const box = gs.box ?? (gs.float ? maskBounds(gs.float) : null);
  if (box && snapOn()) [dx, dy] = snapBox(box, dx, dy);
  return [Math.round(dx), Math.round(dy)];
}
/** A layer moved by (dx, dy): its pixels, mask, text, shape or smart object placement. */
function shiftLayer(l: Layer, dx: number, dy: number): Layer {
  const d = doc!;
  if (liveText(l)) return { ...moveText(l, dx, dy), mask: shiftMask(l.mask, dx, dy) };
  const out: Layer = { ...l };
  if (!l.kind) {
    const c = canvas(d.w, d.h);
    ctx2d(c).drawImage(l.canvas, dx, dy);
    out.canvas = c;
    const v = liveVec(l);
    if (v) {
      out.vec = { ...v, subs: mapSubs(v.subs, (x, y) => [x + dx, y + dy]) };
      out.vecFor = c;
    }
    if (l.smart) {
      const g0 = l.smart.geo;
      const sh = (q: [number, number][] | null) => q?.map(([x, y]) => [x + dx, y + dy] as [number, number]) ?? null;
      out.smart = { ...l.smart, geo: { ...g0, cx: g0.cx + dx, cy: g0.cy + dy, quad: sh(g0.quad), warp: sh(g0.warp) } };
    }
  }
  if (l.board) out.board = [l.board[0] + dx, l.board[1] + dy, l.board[2], l.board[3]];
  out.mask = shiftMask(l.mask, dx, dy);
  return out;
}
function shiftMask(m: HTMLCanvasElement | undefined, dx: number, dy: number) {
  if (!m) return m;
  const c = greyCanvas(m.width, m.height, true);
  ctx2d(c).drawImage(m, dx, dy);
  return c;
}

/** The layer with the lifted pixels at the drag's offset (one canvas per drag, drawn again each time). */
function moved(gs: Gesture): HTMLCanvasElement {
  const b = gs.base!;
  const c = (gs.view ??= canvas(b.width, b.height, isDeep(b)));
  const [dx, dy] = moveDelta(gs);
  const x = ctx2d(c);
  x.clearRect(0, 0, c.width, c.height);
  x.drawImage(b, 0, 0);
  x.drawImage(gs.float!, dx, dy);
  return c;
}

function onMove(e: PointerEvent) {
  const r = cvRect();
  mouse = [e.clientX - r.left, e.clientY - r.top];
  altDown = e.altKey;
  if (!gest || !doc) {
    if (doc && poly) {
      const p = toDoc(e);
      poly.cur = e.shiftKey ? constrain45(poly.pts[poly.pts.length - 1], p) : p;
    }
    if (doc && mag) magneticMove(toDoc(e));
    if (doc && !xf && !spaceDown && (tool === "move" || e.ctrlKey)) {
      const gh = guideAt(mouse);
      cv.style.cursor = gh ? (gh.axis === "v" ? "ew-resize" : "ns-resize") : "";
      if (!gh) setCursor();
    }
    if (doc && xf && !spaceDown) cv.style.cursor = xfCursor(xf, hitXf(xf, toDoc(e), view().zoom, e.ctrlKey || e.metaKey));
    draw();
    return;
  }
  const gs = gest;
  gs.shift = e.shiftKey;
  gs.alt = e.altKey;
  if (gs.kind === "pan") {
    const v = view();
    v.x = gs.vx! + e.clientX - gs.sx!;
    v.y = gs.vy! + e.clientY - gs.sy!;
    draw();
    return;
  }
  if (gs.kind === "resize") {
    const b = B();
    b.size = Math.round(Math.min(1000, Math.max(1, gs.size0! + ((e.clientX - gs.sx!) * 2) / view().zoom)));
    if (tool !== "pencil") b.hardness = Math.round(Math.min(100, Math.max(0, gs.hard0! - (e.clientY - gs.sy!) * 0.5)));
    draw();
    return;
  }
  if (gs.engine) {
    readTilt(e);
    const evs = e.getCoalescedEvents?.() ?? [e];
    for (const ev of evs.length ? evs : [e]) feed(gs, toDoc(ev), pressureOf(ev));
    gs.cur = toDoc(e);
    lastMoveAt = performance.now();
    showStroke(gs);
    return;
  }
  gs.cur = toDoc(e);
  if (gs.kind === "marquee" || gs.kind === "crop" || gs.kind === "shape" || gs.kind === "gradient" || gs.kind === "object") gs.cur = snapPt(gs.cur);
  if (gs.kind === "guide") {
    if (snapOn() && O.showGrid) gs.cur = snapPt(gs.cur);
    draw();
    return;
  }
  if (gs.kind === "rotate") {
    const r = cv.getBoundingClientRect();
    const cx = stage.clientWidth / 2,
      cy = stage.clientHeight / 2;
    const a0 = Math.atan2(gs.sy! - cy, gs.sx! - cx),
      a1 = Math.atan2(e.clientY - r.top - cy, e.clientX - r.left - cx);
    let ang = gs.rot0! + a1 - a0;
    if (e.shiftKey) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
    rotateView(ang, true);
    buildOptions();
    return;
  }
  if (gs.kind === "quickSel") {
    if (qs && Math.hypot(gs.cur[0] - qs.last[0], gs.cur[1] - qs.last[1]) > Math.max(2, brushOf("quickSel").size / 5)) quickGrow(gs.cur);
    return;
  }
  if (gs.kind === "pen") return penMove(gs, gs.cur);
  if (gs.kind === "xform" && xf) {
    dragXf(xf, gs.g0!, gs.handle!, gs.start, gs.cur, { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey });
    xfPreview();
    return;
  }
  if (gs.kind === "lasso") gs.points!.push(gs.cur);
  if (gs.kind === "move") {
    if (gs.ids) {
      const [dx, dy] = moveDelta(gs);
      // the same canvases all through the drag (a new layer-sized canvas each time is slow on big pictures)
      const many = (gs.many ??= new Map<string, HTMLCanvasElement>());
      for (const id of gs.ids) {
        const l = doc.layer(id)!;
        let c = many.get(id);
        if (!c) many.set(id, (c = canvas(doc.w, doc.h, isDeep(l.canvas))));
        const x = ctx2d(c);
        x.clearRect(0, 0, c.width, c.height);
        x.drawImage(l.canvas, dx, dy);
      }
      preview = { id: "", canvas: many.values().next().value ?? canvas(1, 1), many };
    } else preview = { id: doc.active, canvas: moved(gs) };
  }
  draw();
}

function onUp() {
  const gs = gest;
  gest = null;
  if (!gs || !doc) return;
  const d = doc;
  if (gs.engine) {
    endStroke(gs);
    changed();
    return;
  }
  switch (gs.kind) {
    case "resize":
      // the context menu event that follows a right-drag is skipped once
      setTimeout(() => (suppressCtx = false), 400);
      saveOpts();
      buildOptions();
      refreshBrushPanel();
      draw();
      return;
    case "xform":
      buildOptions();
      return;
    case "rotate":
      return;
    case "guide": {
      const gd = gs.guide!;
      const r = cv.getBoundingClientRect();
      const m = [gs.cur[0], gs.cur[1]];
      void r;
      const at = gd.axis === "v" ? m[0] : m[1];
      const out = gd.axis === "v" ? at < 0 || at > d.w : at < 0 || at > d.h;
      const list = [...(gd.axis === "v" ? d.guides.v : d.guides.h)];
      if (gd.i >= 0) list.splice(gd.i, 1);
      if (!out) list.push(Math.round(at));
      lastCmd = t(gd.i < 0 ? "pt.newGuide" : out ? "pt.deleteGuide" : "pt.moveGuide").replace(/…$/, "");
      d.push();
      d.guides = gd.axis === "v" ? { ...d.guides, v: list } : { ...d.guides, h: list };
      break;
    }
    case "quickSel":
      endQuickSel();
      return;
    case "pen":
      penUp(gs);
      return;
    case "patch": {
      const dx = Math.round(gs.cur[0] - gs.start[0]),
        dy = Math.round(gs.cur[1] - gs.start[1]);
      if (dx || dy) applyPatch(dx, dy);
      break;
    }
    case "textbox": {
      const rr = rectOf(gs.start, gs.cur);
      if (rr[2] * view().zoom > 8 && rr[3] * view().zoom > 8) startText([rr[0], rr[1]], [rr[2], rr[3]]);
      else startText(gs.start);
      return;
    }
    case "object": {
      const rr = clampRect(rectOf(gs.start, gs.cur, gs.shift));
      if (rr[2] < 4 || rr[3] < 4) break;
      if (tool === "artboard") {
        lastCmd = t("pt.tool.artboard");
        d.push();
        const ab = { ...d.makeGroup(t("pt.artboardN", { n: d.layers.filter((x) => x.board).length + 1 })), board: rr, pass: false };
        d.layers.push(ab);
        d.active = ab.id;
        d.touch();
      } else void selectSubject(rr, gs.shift && d.sel ? "add" : gs.alt && d.sel ? "subtract" : "replace");
      break;
    }
    case "marquee": {
      const r = marqueeRect(gs.start, gs.cur, gs.shift && !d.sel);
      const op = gs.shift && d.sel ? "add" : gs.alt && d.sel ? "subtract" : "replace";
      if (r[2] < 1 || r[3] < 1) {
        if (op === "replace") d.select(null, null);
        break;
      }
      const p = new Path2D();
      if (tool === "ellipse") p.ellipse(r[0] + r[2] / 2, r[1] + r[3] / 2, r[2] / 2, r[3] / 2, 0, 0, Math.PI * 2);
      else p.rect(Math.round(r[0]), Math.round(r[1]), Math.round(r[2]), Math.round(r[3]));
      selectShape(p, op);
      break;
    }
    case "lasso": {
      if (gs.points!.length < 3) {
        d.select(null, null);
        break;
      }
      selectShape(polyPath(gs.points!), gs.shift && d.sel ? "add" : gs.alt && d.sel ? "subtract" : "replace");
      break;
    }
    case "move": {
      const [dx, dy] = moveDelta(gs);
      preview = null;
      if (!dx && !dy) break;
      if (tool === "contentMove" && !gs.ids) {
        applyContentMove(gs, dx, dy);
        break;
      }
      if (gs.ids) {
        d.push();
        for (const id of gs.ids) d.layers[d.index(id)] = shiftLayer(d.layer(id)!, dx, dy);
        d.touch();
        break;
      }
      const c = moved(gs);
      d.push();
      const ml = d.layer()!;
      d.layers[d.index()] = !d.sel && liveText(ml) ? moveText(ml, dx, dy) : { ...ml, canvas: c };
      if (d.sel) {
        // the selection travels with its pixels
        const m = canvas(d.w, d.h);
        ctx2d(m).drawImage(d.sel.mask, dx, dy);
        let path: Path2D | null = null;
        if (d.sel.path) {
          path = new Path2D();
          path.addPath(d.sel.path, new DOMMatrix().translate(dx, dy));
        }
        d.select(m, path, "replace", false);
      }
      d.touch();
      break;
    }
    case "shape":
      if (Math.hypot(gs.cur[0] - gs.start[0], gs.cur[1] - gs.start[1]) > 1) commitShape(gs.start, gs.cur, gs.shift);
      break;
    case "gradient":
      if (Math.hypot(gs.cur[0] - gs.start[0], gs.cur[1] - gs.start[1]) > 1) commitGradient(gs.start, gs.shift ? constrain45(gs.start, gs.cur) : gs.cur);
      break;
    case "crop": {
      const r = clampRect(rectOf(gs.start, gs.cur, gs.shift));
      cropRect = r[2] > 1 && r[3] > 1 ? r : null;
      buildOptions();
      break;
    }
  }
  changed();
}

function pathMask(p: Path2D): HTMLCanvasElement {
  const m = canvas(doc!.w, doc!.h);
  const x = ctx2d(m);
  x.fillStyle = "#000";
  x.fill(p);
  return m;
}

function pick(p: [number, number], secondary: boolean) {
  const d = doc!;
  const x = Math.floor(p[0]),
    y = Math.floor(p[1]);
  if (x < 0 || y < 0 || x >= d.w || y >= d.h) return;
  const layerSrc = O.sampleAll ? undefined : d.layer()?.canvas;
  if (!layerSrc) picture(d);
  // average of a square around the point (Sample size in the options bar)
  const n = Math.max(1, O.sampleSize);
  const x0 = Math.max(0, x - (n >> 1)),
    y0 = Math.max(0, y - (n >> 1));
  const w = Math.min(d.w, x0 + n) - x0,
    hh = Math.min(d.h, y0 + n) - y0;
  // the whole picture: read from the card's copy where the stage uses one (only the few pixels wanted)
  // a 16-bit layer: from its copy on the card (reading the canvas itself held the first click for 0.66 s)
  const px = layerSrc
    ? ((isDeep(layerSrc) && gpuReadLayer(layerSrc, [x0, y0, w, hh])) || layerSrc.getContext("2d", { willReadFrequently: true })!.getImageData(x0, y0, w, hh).data)
    : ((compOnCard && gpuReadView([x0, y0, w, hh])?.data) || composite(d).getContext("2d", { willReadFrequently: true })!.getImageData(x0, y0, w, hh).data);
  let r = 0,
    gg = 0,
    b = 0,
    a = 0;
  for (let i = 0; i < px.length; i += 4) {
    const al = px[i + 3] / 255;
    r += px[i] * al;
    gg += px[i + 1] * al;
    b += px[i + 2] * al;
    a += al;
  }
  if (!a) return;
  const hex = `#${[r / a, gg / a, b / a].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
  if (pickerSample(hex)) return;
  setColor(hex, secondary);
}

// ---------------------------------------------------------- colours

function setColor(hex: string, secondary = false) {
  if (secondary) O.color2 = hex;
  else {
    O.color = hex;
    O.swatches = [hex, ...O.swatches.filter((s) => s !== hex)].slice(0, 12);
  }
  saveOpts();
  renderColors();
  if (!secondary && tool === "text") {
    textOptsChanged();
    buildOptions();
  }
}
function renderColors() {
  swPrimary.style.background = O.color;
  swSecondary.style.background = O.color2;
  swatchesEl.replaceChildren(
    ...[...O.swatches, ...PALETTE.filter((p) => !O.swatches.includes(p))].slice(0, 24).map((c) =>
      h("button", {
        class: "pt-swatch",
        style: `background:${c}`,
        title: c,
        "aria-label": c,
        onclick: (e: MouseEvent) => setColor(c, e.altKey),
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          setColor(c, true);
        },
      }),
    ),
  );
}
function colorInput(secondary: boolean) {
  const orig = secondary ? O.color2 : O.color;
  // live preview on the swatch while the picker is open; OK keeps it (and adds it to the swatches), Cancel puts it back
  const show = (hex: string) => {
    if (secondary) O.color2 = hex;
    else O.color = hex;
    renderColors();
  };
  openColorPicker({
    value: orig,
    title: t(secondary ? "pt.secondary" : "pt.primary").replace(/\s*\(.*\)$/, ""),
    anchor: secondary ? swSecondary : swPrimary,
    onInput: show,
    onDone: (hex) => setColor(hex, secondary),
    onCancel: () => show(orig),
  });
  if (doc) toast(t("pt.pickFromCanvas"));
}

// ---------------------------------------------------------- documents

function addDoc(d: PaintDoc) {
  docs.push(d);
  setDoc(d);
}
function setDoc(d: PaintDoc | null) {
  finishText(true);
  if (xf) applyTransform();
  poly = null;
  cropRect = null;
  preview = null;
  doc = d;
  setDeep(d?.depth === 16);
  dropComp();
  changed();
  buildOptions();
}
/**
 * Undo, redo or a History row: the step's pixels are fetched from the scratch folder first when they went there
 * (the document is left alone meanwhile), then the step is taken.
 */
let stepping: Promise<void> = Promise.resolve();
function stepHistory(to: "undo" | "redo" | number): Promise<void> {
  const d = doc;
  if (!d) return stepping;
  stepping = stepping.then(async () => {
    await d.ready(to).catch((e) => toast(String(e), "error"));
    if (to === "undo") d.undo();
    else if (to === "redo") d.redo();
    else d.goTo(to);
    changed();
  });
  return stepping;
}
function closeDoc(d: PaintDoc) {
  if (d.dirty && !confirm(t("pt.closeUnsaved", { name: d.name }))) return;
  const i = docs.indexOf(d);
  docs.splice(i, 1);
  void dropAutosave(d);
  d.dispose();
  if (doc === d) setDoc(docs[Math.min(i, docs.length - 1)] ?? null);
  else renderTabs();
}

function renderTabs() {
  tabsEl.replaceChildren(
    ...docs.map((d) =>
      h(
        "div",
        { class: `pt-tab${d === doc ? " on" : ""}`, title: d.path ?? d.name },
        h("button", { class: "pt-tab-name", onclick: () => setDoc(d) }, `${d.dirty ? "• " : ""}${d.name}`),
        h("button", { class: "pt-tab-x", "aria-label": t("dlg.close"), onclick: () => closeDoc(d) }, icon("x", 12)),
      ),
    ),
  );
}

async function newDocDialog() {
  const sizes: [string, number, number][] = [
    [t("pt.sizeTimeline", { w: S.project.seq.width, h: S.project.seq.height }), S.project.seq.width, S.project.seq.height],
    ["1920×1080 (Full HD)", 1920, 1080],
    ["3840×2160 (4K)", 3840, 2160],
    ["1280×720 (YouTube thumbnail)", 1280, 720],
    ["1080×1920 (Shorts)", 1080, 1920],
    ["1080×1080", 1080, 1080],
    ["1080×1350", 1080, 1350],
  ];
  const presetSel = select(sizes.map(([l, w, hh]) => [`${w}x${hh}`, l]), `${sizes[0][1]}x${sizes[0][2]}`, (v) => {
    const [w, hh] = v.split("x");
    wIn.value = w;
    hIn.value = hh;
  });
  const wIn = h("input", { class: "inp sm", type: "number", min: 1, max: MAX_SIDE, value: sizes[0][1] }) as HTMLInputElement;
  const hIn = h("input", { class: "inp sm", type: "number", min: 1, max: MAX_SIDE, value: sizes[0][2] }) as HTMLInputElement;
  const nameIn = h("input", { class: "inp", value: t("pt.untitled", { n: docs.length + 1 }) }) as HTMLInputElement;
  const bgSel = select([["#ffffff", t("pt.bgWhite")], ["#000000", t("pt.bgBlack")], ["transparent", t("pt.bgTransparent")], ["color2", t("pt.bgSecondary")]], "#ffffff", () => {});
  const bitSel = select([["8", t("dp.bits8")], ["16", t("dp.bits16")]], String(doc?.depth ?? 8), () => {});
  const d = dialog(
    bare("pt.newDoc"),
    h(
      "div",
      { class: "form" },
      field(t("pt.name"), nameIn),
      field(t("seqdlg.preset"), presetSel),
      h("div", { class: "form-row" }, field(t("seqdlg.width"), wIn), h("span", { class: "times" }, "×"), field(t("seqdlg.height"), hIn)),
      field(t("seqdlg.bg"), bgSel),
      field(t("dp.depth"), bitSel),
    ),
    [
      h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            const w = Math.min(MAX_SIDE, Math.max(1, Math.round(+wIn.value)));
            const hh = Math.min(MAX_SIDE, Math.max(1, Math.round(+hIn.value)));
            if (tooBig(w, hh)) return void toast(tooBigError(w, hh).message, "error");
            const bg = bgSel.value === "transparent" ? null : bgSel.value === "color2" ? O.color2 : bgSel.value;
            const nd = new PaintDoc(nameIn.value.trim() || "Untitled", w, hh, bg, bitSel.value === "16" ? 16 : 8);
            nd.dirty = false;
            d.close();
            addDoc(nd);
          },
        },
        t("dlg.ok"),
      ),
    ],
  );
}

async function openImages() {
  const r = await open({ multiple: true, filters: [{ name: t("pt.images"), extensions: [...IMAGE_EXT, "psd", "psb", "nvpaint", ...RAW_EXT, ...OTHER_EXT] }] });
  for (const p of !r ? [] : Array.isArray(r) ? r : [r]) {
    try {
      if (isRaw(p)) {
        await openRaw(p);
        continue;
      }
      if (isOther(p)) {
        await openOtherFile(p);
        continue;
      }
      addDoc(/\.ps[db]$/i.test(p) ? await openPsdFile(p) : /\.nvpaint$/i.test(p) ? await openDocFile(p) : await docFromFile(p));
    } catch (e) {
      toast(String(e), "error");
    }
  }
}
/** A camera raw file: decoded, then developed in the Camera Raw window into a new document. */
async function openRaw(path: string, decoded?: RawPic) {
  if (!decoded) toast(t("cr.decoding"));
  const pic = decoded ?? (await decodeRaw(path));
  const file = path.split(/[\\/]/).pop()!;
  const name = file.replace(/\.[^.]+$/, "");
  await new Promise<void>((done) =>
    cameraRawDialog(pic, `${t("cr.title")} — ${file}`, true, (s) => {
      busy(t("cr.developing"), () => {
        // raw and high-dynamic-range pictures open in 16 bits a channel
        const c = developCanvas(pic, s, true, undefined, true);
        const nd = new PaintDoc(name, c.width, c.height, null, 16);
        nd.layers[0] = { ...nd.layers[0], name, canvas: c };
        nd.dirty = true;
        addDoc(nd);
        done();
      });
    }),
  );
}
/** TIFF, PDF, HEIC, AVIF, JPEG XL, EXR…: documents, or a high-dynamic-range picture for Camera Raw. */
async function openOtherFile(path: string) {
  const r = await openOther(path);
  for (const d of r.docs) addDoc(d);
  if (r.hdr) await openRaw(path, r.hdr);
}
/** Edit → Sky Replacement: a new sky layer (masked to the sky) and a lighting layer over the foreground. */
function skyReplace() {
  const d = doc;
  if (!d) return;
  const flat = d.flatten();
  const pickFile = async () => {
    const p = (await pickImages(false))[0];
    return p ? imageCanvas(await loadImage(p)) : null;
  };
  busy(t("sky.finding"), () =>
    skyDialog(flat, pickFile, (s, base, file) => {
      const L = skyLayers(flat, base, s, file);
      lastCmd = t("sky.title");
      d.push(t("sky.title"));
      const light = { ...d.makeLayer(t("sky.lighting"), L.light), mask: alphaToGrey(L.lightMask), blend: "soft-light" as Blend, opacity: s.light / 100 };
      const sky = { ...d.makeLayer(t("sky.layer"), L.sky), mask: alphaToGrey(L.mask) };
      d.addLayer(d.makeLayer(t("sky.edge"), L.edge), false);
      d.addLayer(light, false);
      d.addLayer(sky, false);
      d.touch();
      changed();
    }),
  );
}
/** Select → Refine Hair: the selection's edge decided by colour where it is busy (hair, fur, leaves). */
function refineHairNow() {
  const d = doc;
  if (!d?.sel) return;
  const flat = d.flatten();
  busy(t("ai.refining"), () => {
    lastCmd = t("ai.refineHair");
    d.select(refineHair(flat, d.sel!.mask), null, "replace");
    changed();
  });
}
/** Filter → Skin Smoothing (frequency separation on the skin of the current layer). */
function skinSmoothing() {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  skinDialog(orig, (s) =>
    busy(t("cr.developing"), () => {
      lastCmd = t("skin.title");
      commitLayer(withinSel(orig, smoothSkin(orig, s)));
      changed();
    }),
  );
}
/** Filter → Camera Raw Filter: the same window on the current layer. */
function cameraRawFilter() {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  const alpha = readPx(orig);
  const pic = picOfCanvas(orig);
  cameraRawDialog(pic, t("cr.filter").replace(/…$/, ""), false, (s) => {
    busy(t("cr.developing"), () => {
      lastCmd = t("cr.filter").replace(/…$/, "");
      commitLayer(withinSel(orig, developCanvas(pic, s, false, alpha, isDeep(orig) || doc?.depth === 16)));
      changed();
    });
  });
}
async function openPaintFile() {
  const r = await open({ filters: [{ name: "NekoRMedia Paint", extensions: ["nvpaint"] }] });
  if (!r || Array.isArray(r)) return;
  try {
    addDoc(await openDocFile(r));
  } catch (e) {
    toast(String(e), "error");
  }
}

/** Adds a picture as a new layer, centred (scaled down when it is larger than the canvas). */
function placeCanvas(src: HTMLCanvasElement, name: string, x: number | null = null, y: number | null = null) {
  if (!doc) {
    const nd = new PaintDoc(name, src.width, src.height, null);
    nd.layers[0] = { ...nd.layers[0], name, canvas: src };
    nd.dirty = false;
    addDoc(nd);
    return;
  }
  const d = doc;
  // placed pictures are smart objects (they scale back up without losing quality)
  const sm = placedSmart(src, d, x, y);
  lastCmd = t("pt.placeImage").replace(/…$/, "");
  d.addLayer({ ...d.makeLayer(name, renderSmart(sm, d.w, d.h, fctx())), smart: sm });
  setTool("move");
  changed();
}

async function placeFiles(paths: string[]) {
  for (const p of paths) {
    try {
      placeCanvas(imageCanvas(await loadImage(p)), p.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, ""));
    } catch (e) {
      toast(String(e), "error");
    }
  }
}

async function paste(asNew = false) {
  const items = await readClipboard();
  for (const it of items) {
    if (asNew || !doc) {
      const nd = new PaintDoc(t("pt.pasted"), it.canvas.width, it.canvas.height, null);
      nd.layers[0] = { ...nd.layers[0], name: t("pt.pasted"), canvas: cloneCanvas(it.canvas) };
      addDoc(nd);
    } else placeCanvas(cloneCanvas(it.canvas), t("pt.pasted"), it.x, it.y);
  }
}

/** Selected pixels of the active layer (or of the whole picture), cropped to the selection. */
function copySelection(merged: boolean): { c: HTMLCanvasElement; x: number; y: number } | null {
  const d = doc;
  if (!d) return null;
  const src = merged ? d.flatten() : d.layer()?.canvas;
  if (!src) return null;
  const [x, y, w, hh] = d.sel?.bounds ?? [0, 0, d.w, d.h];
  const full = d.sel ? clipToSelection(d, cloneCanvas(src)) : src;
  const c = canvas(w, hh);
  ctx2d(c).drawImage(full, -x, -y);
  return { c, x, y };
}
async function copy(merged = false) {
  const r = copySelection(merged);
  if (!r) return;
  await copyPixels(r.c, r.x, r.y);
  toast(t("pt.copied"));
}
async function cut() {
  await copy(false);
  clearSelection();
}

function clearSelection() {
  const d = doc;
  if (!d?.layer()) return;
  const l = d.writable();
  const x = ctx2d(l.canvas);
  if (d.sel) {
    x.globalCompositeOperation = "destination-out";
    x.drawImage(d.sel.mask, 0, 0);
  } else x.clearRect(0, 0, d.w, d.h);
  changed();
}
function fillSelection(color: string) {
  const d = doc;
  if (!d?.layer()) return;
  const c = canvas(d.w, d.h);
  const x = ctx2d(c);
  x.fillStyle = color;
  x.fillRect(0, 0, d.w, d.h);
  clipToSelection(d, c);
  commitLayer(paintOnto(d.layer()!, c, 1, "source-over"));
  changed();
}

// ---------------------------------------------------------- image / layer operations

function applyCrop(r: [number, number, number, number] | null = cropRect) {
  const d = doc;
  if (!d || !r || r[2] < 1 || r[3] < 1) return;
  d.transformAll(r[2], r[3], (src, x) => x.drawImage(src, -r[0], -r[1]));
  cropRect = null;
  d.view = null;
  buildOptions();
  changed();
}

function rotate(deg: 90 | -90 | 180) {
  const d = doc;
  if (!d) return;
  const sw = deg === 180 ? d.w : d.h,
    sh = deg === 180 ? d.h : d.w;
  const ow = d.w,
    oh = d.h;
  d.transformAll(sw, sh, (src, x) => {
    x.translate(sw / 2, sh / 2);
    x.rotate((deg * Math.PI) / 180);
    x.drawImage(src, -ow / 2, -oh / 2);
  });
  d.view = null;
  changed();
}
function flipImage(horizontal: boolean) {
  const d = doc;
  if (!d) return;
  d.transformAll(d.w, d.h, (src, x) => {
    if (horizontal) x.setTransform(-1, 0, 0, 1, d.w, 0);
    else x.setTransform(1, 0, 0, -1, 0, d.h);
    x.drawImage(src, 0, 0);
  });
  changed();
}
function flipLayer(horizontal: boolean) {
  const d = doc;
  if (!d?.layer()) return;
  const l = d.writable();
  const src = cloneCanvas(l.canvas);
  const x = ctx2d(l.canvas);
  x.clearRect(0, 0, d.w, d.h);
  if (horizontal) x.setTransform(-1, 0, 0, 1, d.w, 0);
  else x.setTransform(1, 0, 0, -1, 0, d.h);
  x.drawImage(src, 0, 0);
  x.setTransform(1, 0, 0, 1, 0, 0);
  changed();
}

function sizeDialog(kind: "image" | "canvas") {
  const d = doc;
  if (!d) return;
  const wIn = h("input", { class: "inp sm", type: "number", min: 1, max: MAX_SIDE, value: d.w }) as HTMLInputElement;
  const hIn = h("input", { class: "inp sm", type: "number", min: 1, max: MAX_SIDE, value: d.h }) as HTMLInputElement;
  const keep = h("input", { type: "checkbox", class: "chk", checked: kind === "image" }) as HTMLInputElement;
  wIn.addEventListener("input", () => keep.checked && (hIn.value = String(Math.round((+wIn.value * d.h) / d.w))));
  hIn.addEventListener("input", () => keep.checked && (wIn.value = String(Math.round((+hIn.value * d.w) / d.h))));
  const dl = dialog(
    bare(kind === "image" ? "pt.imageSize" : "pt.canvasSize"),
    h(
      "div",
      { class: "form" },
      h("div", { class: "form-row" }, field(t("seqdlg.width"), wIn), h("span", { class: "times" }, "×"), field(t("seqdlg.height"), hIn)),
      h("label", { class: "check-line" }, keep, h("span", {}, t("pt.keepAspect"))),
      kind === "canvas" ? h("p", { class: "keys-note", style: "margin:0" }, t("pt.canvasHint")) : null,
    ),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            const w = Math.min(MAX_SIDE, Math.max(1, Math.round(+wIn.value)));
            const hh = Math.min(MAX_SIDE, Math.max(1, Math.round(+hIn.value)));
            if (tooBig(w, hh)) return void toast(tooBigError(w, hh).message, "error");
            const ow = d.w,
              oh = d.h;
            dl.close();
            if (kind === "image")
              d.transformAll(w, hh, (src, x) => {
                x.imageSmoothingQuality = "high";
                x.drawImage(src, 0, 0, w, hh);
              });
            else d.transformAll(w, hh, (src, x) => x.drawImage(src, Math.round((w - ow) / 2), Math.round((hh - oh) / 2)));
            d.view = null;
            changed();
          },
        },
        t("dlg.ok"),
      ),
    ],
  );
}

// ---------------------------------------------------------- selection commands, layer via copy, free transform

/** A number from a small dialog (null when cancelled). */
function askNumber(title: string, label: string, def: number, min: number, max: number, unit = "px"): Promise<number | null> {
  return new Promise((resolve) => {
    const inp = h("input", { class: "inp sm", type: "number", min, max, value: def }) as HTMLInputElement;
    let done = false;
    const ok = () => {
      done = true;
      const v = Math.min(max, Math.max(min, +inp.value || 0));
      dl.close();
      resolve(v);
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") ok();
    });
    const dl = dialog(
      title,
      h("div", { class: "form" }, field(label, h("div", { class: "form-row" }, inp, h("span", { class: "pt-hint" }, unit)))),
      [h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")), h("button", { class: "btn primary", onclick: ok }, t("dlg.ok"))],
      () => !done && resolve(null),
    );
    setTimeout(() => inp.select(), 0);
  });
}

type SelModify = "feather" | "expand" | "contract" | "border";
async function modifySelection(kind: SelModify) {
  const d = doc;
  if (!d?.sel) return;
  const labels: Record<SelModify, I18nKey> = { feather: "pt.feather", expand: "pt.expand", contract: "pt.contract", border: "pt.border" };
  const r = await askNumber(bare(labels[kind]), t(kind === "feather" ? "pt.featherRadius" : kind === "border" ? "pt.width" : "pt.by"), kind === "feather" ? 8 : 4, 1, 500);
  if (!r || !d.sel) return;
  const m = d.sel.mask;
  const out = kind === "feather" ? feather(m, r) : kind === "expand" ? dilate(m, r) : kind === "contract" ? erode(m, r) : border(m, r / 2, r / 2);
  d.select(out, null);
  changed();
}

function selectLayerPixels(l = doc?.layer(), op: "replace" | "add" | "subtract" | "intersect" = "replace") {
  const d = doc;
  if (!d || !l) return;
  lastCmd = t("pt.selectLayerPixels");
  d.select(l.kind === "group" ? d.rendered(l) : cloneCanvas(l.canvas), null, op);
  changed();
}

/** Ctrl+J / Ctrl+Shift+J: the selected pixels (or the whole layer) on a new layer, copied or cut. */
function layerVia(cut: boolean) {
  const d = doc;
  const l = d?.layer();
  if (!d || !l) return;
  if (!d.sel) {
    d.duplicateLayer();
    changed();
    return;
  }
  const c = clipToSelection(d, cloneCanvas(l.canvas));
  d.push();
  if (cut) {
    const lc = cloneCanvas(l.canvas);
    const x = ctx2d(lc);
    x.globalCompositeOperation = "destination-out";
    x.drawImage(d.sel.mask, 0, 0);
    d.layers[d.index()] = { ...l, canvas: lc };
  }
  d.addLayer(d.makeLayer(t(cut ? "pt.layerCut" : "pt.layerCopy"), c), false);
  d.select(null, null, "replace", false);
  changed();
}

/** Edit → Content-aware fill: the selection filled from what is around it. */
function contentFill() {
  const d = doc;
  if (!d?.layer()) return;
  if (!d.sel) return toast(t("pt.needSelection"), "error");
  void healLayer(d.sel.mask, d.sel.bounds, healOpts(false), true);
}

/** Edit → Content-Aware Fill…: the workspace with the sampling area, adaptation, output and a live preview. */
function contentFillDialog() {
  const d = doc;
  const l = d?.layer();
  if (!d || !l) return;
  if (!d.sel) return toast(t("pt.needSelection"), "error");
  const grey = greyTarget();
  const id = tl()?.id ?? d.active;
  contentFillWorkspace({
    src: tl()!.canvas,
    visible: () => d.flatten(),
    canSampleAll: !grey,
    hole: d.sel.mask,
    bounds: d.sel.bounds,
    run: (o, progress, signal) => healAsync(tl()!.canvas, d.sel!.mask, d.sel!.bounds, o, progress, signal),
    progress: withProgress,
    onOk: (out, to) => {
      if (doc !== d || (tl()?.id ?? d.active) !== id) return;
      if (to === "current" || grey) commitLayer(out, id);
      else {
        let c = out;
        if (to === "new") {
          // only the fill: the rest of the new layer stays empty
          c = cloneCanvas(out);
          const x = ctx2d(c);
          x.globalCompositeOperation = "destination-in";
          x.drawImage(d.sel!.mask, 0, 0);
        }
        d.addLayer(d.makeLayer(t(to === "new" ? "caf.layerName" : "pt.layerCopy"), c), false);
      }
      changed();
    },
  });
}

/** The spot healing brush's and the fill's patch sources: the layer, or what is visible (asked for, or the layer is empty). */
function healOpts(all = O.healAll) {
  const d = doc!;
  const grey = greyTarget();
  return { sample: grey ? undefined : () => d.flatten(), sampleAll: all && !grey };
}

/**
 * Heals `hole` on the active layer: a small hole at once, a big one in the background behind a progress window
 * (Cancel or Esc stops it). `say`: tell when there is nothing to copy.
 */
async function healLayer(hole: HTMLCanvasElement, b: [number, number, number, number], o: ReturnType<typeof healOpts>, say: boolean) {
  const d = doc!;
  const id = tl()?.id ?? d.active;
  const src = tl()!.canvas;
  let out: HTMLCanvasElement | null | undefined;
  try {
    out = b[2] * b[3] < 40_000 ? heal(src, hole, b, o) : await withProgress(t("pt.filling"), (p, s) => healAsync(src, hole, b, o, p, s));
  } catch (e) {
    return toast(String(e), "error");
  }
  if (out === undefined) return; // cancelled
  if (!out) return say ? toast(t("pt.fillNothing"), "error") : undefined;
  // the document or layer may have changed meanwhile (the window was open, so normally not)
  if (doc !== d || (tl()?.id ?? d.active) !== id) return;
  commitLayer(out, id);
  changed();
}

/**
 * Runs a long job behind a modal progress window with Cancel (Esc too); the window fades in only if it takes a
 * moment. Undefined when cancelled.
 */
async function withProgress<T>(title: string, run: (progress: (f: number) => void, signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const ac = new AbortController();
  const fill = h("div", { class: "pbar-fill" });
  const pct = h("span", { class: "pt-prog-pct" }, "0%");
  const dl = dialog(title, h("div", { class: "pt-prog" }, h("div", { class: "pbar" }, fill), pct), [h("button", { class: "btn", onclick: () => ac.abort() }, t("dlg.cancel"))], () => ac.abort());
  dl.el.classList.add("pt-prog-dlg");
  try {
    return await run((f) => {
      const v = `${Math.round(f * 100)}%`;
      fill.style.width = v;
      pct.textContent = v;
    }, ac.signal);
  } catch (e) {
    if (ac.signal.aborted) return undefined;
    throw e;
  } finally {
    // closed directly: its own close would cancel
    dl.el.close();
    dl.el.remove();
  }
}

/** Edit → Stroke: a band along the selection (or the layer's pixels) in the primary colour. */
function strokeDialog() {
  const d = doc;
  if (!d?.layer()) return;
  const mask = d.sel?.mask ?? cloneCanvas(d.layer()!.canvas);
  const wIn = h("input", { class: "inp sm", type: "number", min: 1, max: 500, value: O.strokeW }) as HTMLInputElement;
  const posSel = select([["inside", t("pt.strokeInside")], ["center", t("pt.strokeCenter")], ["outside", t("pt.strokeOutside")]], "center", () => {});
  const dl = dialog(
    bare("pt.strokeSel"),
    h("div", { class: "form" }, field(t("pt.width"), h("div", { class: "form-row" }, wIn, h("span", { class: "pt-hint" }, "px"))), field(t("pt.strokePos"), posSel)),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            const w = Math.min(500, Math.max(1, +wIn.value || 1));
            O.strokeW = w;
            saveOpts();
            dl.close();
            const pos = posSel.value;
            const band = border(mask, pos === "inside" ? w : pos === "center" ? w / 2 : 0, pos === "outside" ? w : pos === "center" ? w / 2 : 0);
            const x = ctx2d(band);
            x.globalCompositeOperation = "source-in";
            x.fillStyle = O.color;
            x.fillRect(0, 0, band.width, band.height);
            commitLayer(paintOnto(d.layer()!, band, 1, "source-over"));
            changed();
          },
        },
        t("dlg.ok"),
      ),
    ],
  );
}

/** other layers (a group's, picked ones) and masks transformed with the same box */
let xfExtra: { id: string; x: Xf; mask: boolean }[] = [];
function syncExtra() {
  if (!xf) return;
  for (const e of xfExtra) Object.assign(e.x, { cx: xf.cx, cy: xf.cy, w: xf.w, h: xf.h, rot: xf.rot, quad: xf.quad && xf.quad.map((q) => [...q] as P2), warp: xf.warp && xf.warp.map((q) => [...q] as P2), mode: xf.mode });
}
type P2 = [number, number];
/** A transform of `c`'s pixels inside box `b` (all of them lifted; a mask keeps white behind). */
function xfFor(id: string, c: HTMLCanvasElement, b: [number, number, number, number], mask: boolean): Xf {
  const d = doc!;
  const float = canvas(b[2], b[3]);
  ctx2d(float).drawImage(c, -b[0], -b[1]);
  const base = mask ? cloneCanvas(c) : canvas(d.w, d.h);
  if (mask) {
    const bg = ctx2d(base);
    bg.fillStyle = "#fff";
    bg.fillRect(b[0], b[1], b[2], b[3]);
  }
  return { layerId: id, float, base, mask: null, bx: b[0], by: b[1], bw: b[2], bh: b[3], cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, w: b[2], h: b[3], rot: 0, quad: null, warp: null, mode: "free" };
}
function xfPreview() {
  if (!xf) return;
  syncExtra();
  if (xf.layerId === "__sel") return draw();
  if (xfExtra.length) {
    const many = new Map<string, HTMLCanvasElement>();
    if (doc!.layer(xf.layerId) && !doc!.layer(xf.layerId)!.kind) many.set(xf.layerId, renderXf(xf));
    for (const e of xfExtra) if (!e.mask) many.set(e.id, renderXf(e.x));
    preview = { id: "", canvas: canvas(1, 1), many };
  } else if (xf.layerId.startsWith("__mask:")) preview = { id: xf.layerId.slice(7), canvas: renderXf(xf), mask: true };
  else preview = { id: xf.layerId, canvas: renderXf(xf) };
  draw();
}
function startTransform() {
  const d = doc;
  if (!d || xf) return;
  finishText(true);
  poly = null;
  cropRect = null;
  xfExtra = [];
  const l = d.layer();
  if (!l) return;
  if (!movable()) return;
  if (!d.shown(l)) return toast(t("pt.hiddenLayer"), "error");
  lastCmd = t("pt.freeTransform").replace(/…$/, "");
  if (l.smart && !d.sel) xf = smartXf(l, d);
  else if (l.kind === "group" || (picked.size > 1 && !d.sel)) {
    // a group or several layers: one box around all their pixels, each layer transformed alike
    const ids = moveSet().filter((id) => !d.layer(id)!.kind);
    const box = unionBox(ids);
    if (!box) return toast(t("pt.xfEmpty"), "error");
    const main = d.layer(ids[0])!;
    xf = xfFor(main.id, main.canvas, box, false);
    for (const id of ids.slice(1)) xfExtra.push({ id, x: xfFor(id, d.layer(id)!.canvas, box, false), mask: false });
    for (const id of ids) {
      const m = d.layer(id)!.mask;
      if (m) xfExtra.push({ id, x: xfFor(id, m, box, true), mask: true });
    }
  } else if (greyTarget() && l.mask && !d.sel) {
    xf = xfFor(l.id, l.mask, [0, 0, d.w, d.h], true);
    xf.layerId = "__mask:" + l.id;
  } else {
    if (l.kind) return toast(t("pt.notPixels"), "error");
    xf = startXf(d);
    if (xf && l.mask && !d.sel) xfExtra.push({ id: l.id, x: xfFor(l.id, l.mask, [xf.bx, xf.by, xf.bw, xf.bh], true), mask: true });
  }
  if (!xf) return toast(t("pt.xfEmpty"), "error");
  cv.style.cursor = "move";
  xfPreview();
  buildOptions();
}
function applyTransform() {
  const d = doc;
  const x = xf;
  xf = null;
  preview = null;
  if (!d || !x) return;
  syncExtra2(x);
  if (x.layerId === "__sel") {
    lastCmd = t("pt.transformSel");
    d.select(renderXf(x, true), null);
    setTool(tool);
    return changed();
  }
  d.push();
  if (x.layerId.startsWith("__mask:")) {
    const id = x.layerId.slice(7);
    d.layers[d.index(id)] = { ...d.layer(id)!, mask: renderXf(x, true) };
  } else {
    const l = d.layer(x.layerId);
    if (l?.smart && !l.kind && x.float === l.smart.src) {
      const sm = { ...l.smart, geo: { cx: x.cx, cy: x.cy, w: x.w, h: x.h, rot: x.rot, quad: x.quad, warp: x.warp } };
      d.layers[d.index(l.id)] = { ...l, smart: sm, canvas: renderSmart(sm, d.w, d.h, fctx()) };
    } else if (l && liveVec(l) && isAffine(x) && !d.sel) {
      const m = xfMatrix(x);
      const v = liveVec(l)!;
      const nv = { ...v, subs: mapSubs(v.subs, (px, py) => {
        const q = m.transformPoint(new DOMPoint(px - x.bx, py - x.by));
        return [q.x, q.y];
      }) };
      const c = renderVec(nv, d.w, d.h);
      d.layers[d.index(l.id)] = { ...l, canvas: c, vec: nv, vecFor: c };
    } else if (l) {
      d.layers[d.index(x.layerId)] = { ...l, canvas: renderXf(x, true), smart: undefined };
      if (x.mask) d.select(xfMask(x, d.w, d.h), null, "replace", false);
    }
    for (const e of xfExtra) {
      const el = d.layer(e.id);
      if (!el) continue;
      d.layers[d.index(e.id)] = e.mask ? { ...el, mask: renderXf(e.x, true) } : { ...el, canvas: renderXf(e.x, true), smart: undefined, textFor: undefined, vecFor: undefined };
    }
  }
  xfExtra = [];
  d.touch();
  setTool(tool);
  changed();
}
function syncExtra2(x: Xf) {
  for (const e of xfExtra) Object.assign(e.x, { cx: x.cx, cy: x.cy, w: x.w, h: x.h, rot: x.rot, quad: x.quad, warp: x.warp, mode: x.mode });
}
function cancelTransform() {
  xf = null;
  xfExtra = [];
  preview = null;
  setTool(tool);
  draw();
}
function xfTurn(fn: (x: Xf) => void) {
  if (!xf) return;
  fn(xf);
  xfPreview();
  buildOptions();
}
const XF_MODES: [XfMode, IconName, I18nKey][] = [
  ["free", "scaling", "pt.xf.free"],
  ["skew", "skew", "pt.xf.skew"],
  ["distort", "distort", "pt.xf.distort"],
  ["perspective", "perspective", "pt.xf.perspective"],
  ["warp", "warp", "pt.xf.warp"],
];
function xfMenu(): MenuItem[] {
  return [
    { label: t("pt.applyXf"), shortcut: "Enter", run: applyTransform },
    { label: t("dlg.cancel"), shortcut: "Esc", run: cancelTransform },
    { sep: true },
    ...XF_MODES.map(([m, , label]): MenuItem => ({ label: t(label), checked: xf?.mode === m, run: () => xfTurn((x) => setMode(x, m)) })),
    { sep: true },
    { label: t("pt.rotateCw"), run: () => xfTurn((x) => turnXf(x, "cw")) },
    { label: t("pt.rotateCcw"), run: () => xfTurn((x) => turnXf(x, "ccw")) },
    { label: t("pt.rotate180"), run: () => xfTurn((x) => turnXf(x, "180")) },
    { label: t("pt.flipH"), run: () => xfTurn((x) => turnXf(x, "flipH")) },
    { label: t("pt.flipV"), run: () => xfTurn((x) => turnXf(x, "flipV")) },
    { sep: true },
    { label: t("pt.xfReset"), run: () => xfTurn(resetXf) },
  ];
}

/** Right-click on the canvas with a tool that has no brush: what makes sense here and now. */
function canvasMenu(p: [number, number]): MenuItem[] {
  const d = doc!;
  const items: MenuItem[] = [];
  const opt = (label: string, on: boolean, set: () => void): MenuItem => ({ label, checked: on, run: () => (set(), saveOpts(), buildOptions()) });
  if (tool === "move") {
    const hits = layersAt(p);
    if (hits.length) items.push(...hits.map((l) => ({ label: l.name, checked: l.id === d.active, run: () => ((d.active = l.id), changed()) })), { sep: true });
    items.push(opt(t("pt.opt.autoSelect"), O.autoSelect, () => (O.autoSelect = !O.autoSelect)), { sep: true });
  }
  if (tool === "crop" && cropRect)
    items.push({ label: t("pt.applyCrop"), shortcut: "Enter", run: () => applyCrop() }, { label: t("dlg.cancel"), shortcut: "Esc", run: () => ((cropRect = null), buildOptions(), draw()) }, { sep: true });
  if (tool === "polyLasso" && poly) items.push({ label: t("pt.closeLasso"), shortcut: "Enter", run: closePoly }, { label: t("dlg.cancel"), shortcut: "Esc", run: () => ((poly = null), draw()) }, { sep: true });
  if (tool === "shape") items.push(...SHAPES.map(([id, , label]) => opt(t(label), O.shape === id, () => (O.shape = id))), { sep: true });
  if (tool === "gradient") items.push(...GRADS.map(([id, label]) => opt(t(label), O.gradType === id, () => (O.gradType = id))), opt(t("pt.opt.reverse"), O.gradReverse, () => (O.gradReverse = !O.gradReverse)), { sep: true });
  if (tool === "eyedropper") items.push(...SAMPLE_SIZES.map(([n, label]) => opt(label(), O.sampleSize === n, () => (O.sampleSize = n))), opt(t("pt.opt.sampleAll"), O.sampleAll, () => (O.sampleAll = !O.sampleAll)), { sep: true });
  if (tool === "fill" || tool === "wand" || tool === "magicEraser")
    items.push(opt(t("pt.opt.contiguous"), O.contiguous, () => (O.contiguous = !O.contiguous)), opt(t("pt.opt.sampleAll"), O.sampleAll, () => (O.sampleAll = !O.sampleAll)), { sep: true });
  if (d.sel)
    items.push(
      { label: t("pt.deselect"), shortcut: "Ctrl+D", run: () => (d.select(null, null), changed()) },
      { label: t("pt.invertSel"), shortcut: "Ctrl+Shift+I", run: () => (d.invertSelection(), changed()) },
      { label: t("pt.feather"), shortcut: "Shift+F6", run: () => modifySelection("feather") },
      { label: t("pt.modifySel"), sub: modifyMenu },
      { sep: true },
      { label: t("pt.layerViaCopy"), shortcut: "Ctrl+J", run: () => layerVia(false) },
      { label: t("pt.layerViaCut"), shortcut: "Ctrl+Shift+J", run: () => layerVia(true) },
      { label: t("pt.freeTransform"), shortcut: "Ctrl+T", run: startTransform },
      { sep: true },
      { label: t("pt.fillPrimary"), shortcut: "Alt+Backspace", run: () => fillSelection(O.color) },
      { label: t("pt.contentFill"), shortcut: "Shift+Backspace", run: contentFill },
      { label: t("pt.strokeSel"), run: strokeDialog },
      { label: t("pt.clear"), shortcut: "Delete", run: clearSelection },
      { sep: true },
      { label: t("pt.copy"), shortcut: "Ctrl+C", run: () => copy(false) },
      { label: t("pt.cut"), shortcut: "Ctrl+X", run: cut },
      { label: t("pt.cropToSel"), run: () => applyCrop(d.sel!.bounds) },
    );
  else
    items.push(
      { label: t("pt.selectAll"), shortcut: "Ctrl+A", run: () => (d.selectAll(), changed()) },
      { label: t("pt.selectLayerPixels"), run: () => selectLayerPixels() },
      { sep: true },
      { label: t("pt.freeTransform"), shortcut: "Ctrl+T", run: startTransform },
      { label: t("pt.paste"), shortcut: "Ctrl+V", run: () => paste(false) },
      { label: t("pt.newLayer"), shortcut: "Ctrl+Shift+N", run: () => (d.addLayer(d.makeLayer(t("pt.layerN", { n: d.layers.length + 1 }))), changed()) },
      { label: t("pt.duplicateLayer"), shortcut: "Ctrl+J", run: () => (d.duplicateLayer(), changed()) },
    );
  return items;
}
function modifyMenu(): MenuItem[] {
  const off = !doc?.sel;
  return [
    { label: t("pt.expand"), disabled: off, run: () => modifySelection("expand") },
    { label: t("pt.contract"), disabled: off, run: () => modifySelection("contract") },
    { label: t("pt.border"), disabled: off, run: () => modifySelection("border") },
    { label: t("pt.feather"), disabled: off, run: () => modifySelection("feather") },
  ];
}

// ---------------------------------------------------------- brush popup (right-click) and brush settings panel

const present = (...xs: (HTMLElement | null)[]) => xs.filter((x): x is HTMLElement => !!x);
let popEl: HTMLElement | null = null;
function closePop() {
  popEl?.remove();
  popEl = null;
  document.removeEventListener("pointerdown", popOutside, true);
}
function popOutside(e: PointerEvent) {
  if (popEl && !popEl.contains(e.target as Node)) closePop();
}
function showPop(el: HTMLElement, x: number, y: number) {
  closePop();
  popEl = el;
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  setTimeout(() => document.addEventListener("pointerdown", popOutside, true));
  el.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Enter") closePop();
  });
  el.focus({ preventScroll: true });
}

/** A labelled slider bound to a brush setting. */
function brushSlider(label: I18nKey, key: keyof BrushSettings, min: number, max: number, unit: string, after: () => void) {
  const b = B();
  const out = h("span", { class: "pt-val" }, `${b[key]}${unit}`);
  const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value: b[key] as number }) as HTMLInputElement;
  r.addEventListener("input", () => {
    (B() as unknown as Record<string, number>)[key] = +r.value;
    out.textContent = `${r.value}${unit}`;
    after();
    draw();
  });
  r.addEventListener("change", () => {
    saveOpts();
    buildOptions();
  });
  return h("label", { class: "pt-brow" }, h("span", { class: "pt-blabel" }, t(label)), r, out);
}
function brushCheck(label: I18nKey, key: "pressureSize" | "pressureOpacity" | "airbrush" | "tilt", after: () => void) {
  const c = h("input", { type: "checkbox", class: "chk", checked: !!B()[key] }) as HTMLInputElement;
  c.addEventListener("change", () => {
    B()[key] = c.checked;
    saveOpts();
    after();
    buildOptions();
  });
  return h("label", { class: "pt-bcheck" }, c, h("span", {}, t(label)));
}

const presetName = (p: Preset) => (p.key ? t(p.key) : (p.name ?? ""));
/** Preset buttons with a sample stroke; picking one keeps the tool's size. */
function presetGrid(after: () => void): HTMLElement {
  const all = [...PRESETS, ...O.userPresets];
  return h(
    "div",
    { class: "pt-presets" },
    ...all.map((p) => {
      const pv = strokePreview({ ...BRUSH_DEFAULT, ...p.b, size: 14 }, 88, 30, "#e6e6e6", tool === "pencil");
      pv.className = "pt-preset-cv";
      return h(
        "button",
        {
          class: "pt-preset",
          title: presetName(p),
          "aria-label": presetName(p),
          onclick: () => {
            Object.assign(B(), p.b);
            saveOpts();
            buildOptions();
            after();
          },
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            if (!O.userPresets.includes(p)) return;
            showMenu(e.clientX, e.clientY, [{ label: t("pt.deletePreset"), run: () => ((O.userPresets = O.userPresets.filter((x) => x !== p)), saveOpts(), after()) }]);
          },
        },
        pv,
        h("span", { class: "pt-preset-name" }, presetName(p)),
      );
    }),
  );
}
async function savePreset(after: () => void) {
  const name = await askName(t("pt.savePreset"), t("pt.myBrush", { n: O.userPresets.length + 1 }), t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  const { size: _size, ...look } = B();
  O.userPresets.push({ id: `u${Date.now()}`, name, b: look });
  saveOpts();
  after();
}

/** Right-click with a brush tool: size, hardness and presets at the pointer (as in Photoshop). */
function brushPopup(x: number, y: number) {
  const fill = (el: HTMLElement) => {
    const re = () => fill(el);
    el.replaceChildren(
      ...present(
      h("div", { class: "pt-pop-h" }, t(toolDef(tool).label)),
      brushSlider("pt.opt.size", "size", 1, 1000, " px", () => {}),
      tool === "pencil" ? null : brushSlider("pt.opt.hardness", "hardness", 0, 100, "%", () => {}),
      presetGrid(re),
      h(
        "div",
        { class: "pt-pop-btns" },
        h("button", { class: "btn btn-sm", onclick: () => (closePop(), toggleBrushPanel(true)) }, icon("sliders", 13), t("pt.brushSettings")),
        h("button", { class: "btn btn-sm", onclick: () => savePreset(re) }, icon("plus", 13), t("pt.savePreset")),
      ),
      ),
    );
  };
  const el = h("div", { class: "pt-pop pt-bpop", tabindex: -1 });
  fill(el);
  showPop(el, x, y);
}

let panelEl: HTMLElement | null = null;
let panelPreview: HTMLCanvasElement | null = null;
function toggleBrushPanel(on = !panelEl) {
  if (!on) {
    panelEl?.remove();
    panelEl = null;
    return;
  }
  if (!panelEl) {
    panelEl = h("div", { class: "pt-bpanel", tabindex: -1 });
    panelEl.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" || e.key === "F5") {
        e.preventDefault();
        toggleBrushPanel(false);
      }
    });
    panelEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    stage.append(panelEl);
  }
  refreshBrushPanel();
}
function updatePanelPreview() {
  if (!panelPreview) return;
  const pv = strokePreview({ ...B(), size: Math.min(B().size, 26) }, 236, 64, O.color, tool === "pencil");
  const x = ctx2d(panelPreview);
  x.clearRect(0, 0, panelPreview.width, panelPreview.height);
  x.drawImage(pv, 0, 0);
}
/** Rebuilds the panel for the current tool (it follows tool changes). */
function refreshBrushPanel() {
  if (!panelEl) return;
  if (!BRUSH_TOOLS.has(tool)) {
    panelEl.replaceChildren(h("div", { class: "pt-pop-h" }, t("pt.brushSettings"), iconButton("x", t("dlg.close"), () => toggleBrushPanel(false), "pt-pop-x")), h("p", { class: "pt-hint pt-bnote" }, t("pt.noBrushTool")));
    return;
  }
  const b = B();
  const upd = () => updatePanelPreview();
  panelPreview = canvas(236, 64);
  panelPreview.className = "pt-bpreview";
  const tipBtns = h(
    "div",
    { class: "pt-seg pt-tips" },
    ...[...TIPS, ...[...customTips.keys()].map((id) => `custom:${id}` as TipName)].map((tp: TipName) => {
      const c = tipCanvas(tp, 22, tp === "round" || tp === "square" ? Math.min(b.hardness, 90) : 70, "#e6e6e6");
      c.className = "pt-tipcv";
      const name = tp.startsWith("custom:") ? (customTips.get(tp.slice(7))?.name ?? "") : t(`pt.tip.${tp}` as I18nKey);
      const btn = h("button", { class: `ibtn pt-tip${b.tip === tp ? " on" : ""}`, title: name, "aria-label": name }, c);
      btn.addEventListener("click", () => {
        B().tip = tp;
        saveOpts();
        refreshBrushPanel();
      });
      if (tp.startsWith("custom:"))
        btn.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          if (!confirm(t("pt.deleteTip", { name }))) return;
          removeCustomTip(tp.slice(7));
          for (const k of Object.keys(O.brushes)) if (O.brushes[k].tip === tp) O.brushes[k].tip = "round";
          saveOpts();
          refreshBrushPanel();
        });
      return btn;
    }),
  );
  const optSelect = (label: I18nKey, items: [string, string][], value: string, set: (v: string) => void) =>
    h("label", { class: "pt-brow" }, h("span", { class: "pt-blabel" }, t(label)), select(items, value, (v) => (set(v), saveOpts(), updatePanelPreview())));
  const numRow = (label: I18nKey, value: number, min: number, max: number, set: (v: number) => void, unit = "%") => {
    const out = h("span", { class: "pt-val" }, `${value}${unit}`);
    const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value }) as HTMLInputElement;
    r.addEventListener("input", () => {
      set(+r.value);
      out.textContent = `${r.value}${unit}`;
      updatePanelPreview();
    });
    r.addEventListener("change", saveOpts);
    return h("label", { class: "pt-brow" }, h("span", { class: "pt-blabel" }, t(label)), r, out);
  };
  const tipItems: [string, string][] = [["", t("pt.none")], ...TIPS.map((x): [string, string] => [x, t(`pt.tip.${x}` as I18nKey)]), ...[...customTips].map(([id, v]): [string, string] => [`custom:${id}`, v.name])];
  const extra = tool === "brush" || tool === "pencil" || tool === "eraser" || tool === "mixer"
    ? [
        h("div", { class: "pt-bsec" }, t("pt.bsec.color")),
        numRow("pt.opt.fgbgJitter", b.fgbgJitter ?? 0, 0, 100, (v) => (B().fgbgJitter = v)),
        numRow("pt.opt.satJitter", b.satJitter ?? 0, 0, 100, (v) => (B().satJitter = v)),
        numRow("pt.opt.briJitter", b.briJitter ?? 0, 0, 100, (v) => (B().briJitter = v)),
        h("div", { class: "pt-bsec" }, t("pt.bsec.texture")),
        optSelect("pt.opt.texture", [["", t("pt.none")], ...patterns.map((p): [string, string] => [p.id, p.name])], b.texture ?? "", (v) => (B().texture = v || null)),
        numRow("ls.scale", b.texScale ?? 100, 10, 400, (v) => (B().texScale = v)),
        numRow("ls.depth", b.texDepth ?? 60, 0, 100, (v) => (B().texDepth = v)),
        h("div", { class: "pt-bsec" }, t("pt.bsec.dual")),
        optSelect("pt.opt.dualTip", tipItems, b.dualTip ?? "", (v) => (B().dualTip = (v || null) as TipName | null)),
        numRow("pt.opt.size", b.dualSize ?? 60, 5, 300, (v) => (B().dualSize = v)),
        numRow("pt.opt.scatter", b.dualScatter ?? 50, 0, 300, (v) => (B().dualScatter = v)),
      ]
    : [];
  const blendRow =
    tool === "brush" || tool === "pencil"
      ? h(
          "label",
          { class: "pt-brow" },
          h("span", { class: "pt-blabel" }, t("pt.opt.mode")),
          select(BRUSH_BLENDS.map((m) => [m, t(BLEND_LABEL[m] ?? (m === "destination-over" ? "pt.blend.behind" : "blend.normal"))]), b.blend, (v) => ((B().blend = v as GlobalCompositeOperation), saveOpts(), buildOptions())),
        )
      : null;
  panelEl.replaceChildren(
    ...present(
    h("div", { class: "pt-pop-h" }, `${t("pt.brushSettings")} · ${t(toolDef(tool).label)}`, iconButton("x", t("dlg.close"), () => toggleBrushPanel(false), "pt-pop-x")),
    panelPreview,
    h("div", { class: "pt-bsec" }, t("pt.bsec.tip")),
    tipBtns,
    brushSlider("pt.opt.size", "size", 1, 1000, " px", upd),
    tool === "pencil" ? null : brushSlider("pt.opt.hardness", "hardness", 0, 100, "%", upd),
    brushSlider("pt.opt.spacing", "spacing", 1, 300, "%", upd),
    brushSlider("pt.opt.angle", "angle", -180, 180, "°", upd),
    brushSlider("pt.opt.roundness", "roundness", 2, 100, "%", upd),
    h("div", { class: "pt-bsec" }, t("pt.bsec.dynamics")),
    brushSlider("pt.opt.sizeJitter", "sizeJitter", 0, 100, "%", upd),
    brushSlider("pt.opt.angleJitter", "angleJitter", 0, 100, "%", upd),
    brushSlider("pt.opt.scatter", "scatter", 0, 300, "%", upd),
    brushSlider("pt.opt.count", "count", 1, 8, "", upd),
    h("div", { class: "pt-bsec" }, t("pt.bsec.transfer")),
    tool === "heal" ? null : brushSlider("pt.opt.flow", "flow", 1, 100, "%", upd),
    brushSlider("pt.opt.opacityJitter", "opacityJitter", 0, 100, "%", upd),
    tool === "brush" || tool === "pencil" ? brushSlider("pt.opt.hueJitter", "hueJitter", 0, 100, "%", upd) : null,
    brushSlider("pt.opt.smoothing", "smoothing", 0, 100, "%", upd),
    blendRow,
    h("div", { class: "pt-bchecks" }, brushCheck("pt.opt.pressureSize", "pressureSize", upd), brushCheck("pt.opt.pressureOpacity", "pressureOpacity", upd), brushCheck("pt.opt.airbrush", "airbrush", upd), brushCheck("pt.opt.tilt", "tilt", upd)),
    ...extra,
    h("div", { class: "pt-pop-btns" }, h("button", { class: "btn btn-sm", onclick: importAbr }, icon("download", 13), t("pt.importAbr")), h("button", { class: "btn btn-sm", onclick: defineBrush }, icon("plus", 13), t("pt.defineBrush"))),
    h("div", { class: "pt-bsec" }, t("pt.bsec.presets")),
    presetGrid(refreshBrushPanel),
    h("div", { class: "pt-pop-btns" }, h("button", { class: "btn btn-sm", onclick: () => savePreset(refreshBrushPanel) }, icon("plus", 13), t("pt.savePreset")), h("button", { class: "btn btn-sm", onclick: () => (Object.assign(B(), BRUSH_DEFAULT, TOOL_BRUSH[tool]), saveOpts(), buildOptions(), refreshBrushPanel()) }, icon("reset", 13), t("pt.resetBrush"))),
    ),
  );
  updatePanelPreview();
}

// ---------------------------------------------------------- adjustments (canvas filters, previewed live)

type AdjustKind = "brightness" | "hsl" | "blur" | "invert" | "desaturate" | "sharpen" | PixelAdjust;
const PIXEL_KINDS = new Set<string>(["levels", "threshold", "posterize", "noise", "mosaic", "vibrance"]);

function filterFor(kind: AdjustKind, v: number[]): string {
  switch (kind) {
    case "brightness":
      return `brightness(${100 + v[0]}%) contrast(${100 + v[1]}%)`;
    case "hsl":
      return `hue-rotate(${v[0]}deg) saturate(${100 + v[1]}%) brightness(${100 + v[2]}%)`;
    case "blur":
      return `blur(${v[0]}px)`;
    case "invert":
      return "invert(100%)";
    case "desaturate":
      return "grayscale(100%)";
    default:
      return "none";
  }
}

function adjusted(layer: Layer, kind: AdjustKind, v: number[]): HTMLCanvasElement {
  const d = doc!;
  let fx: HTMLCanvasElement;
  if (kind === "sharpen") fx = sharpenCanvas(layer.canvas, v[0]);
  else if (PIXEL_KINDS.has(kind)) fx = pixelAdjust(kind as PixelAdjust, layer.canvas, v);
  else {
    fx = canvas(d.w, d.h);
    const x = ctx2d(fx);
    x.filter = filterFor(kind, v);
    x.drawImage(layer.canvas, 0, 0);
    x.filter = "none";
  }
  if (!d.sel) return fx;
  // only inside the selection: original outside, adjusted inside
  clipToSelection(d, fx);
  const out = cloneCanvas(layer.canvas);
  const ox = ctx2d(out);
  ox.globalCompositeOperation = "destination-out";
  ox.drawImage(d.sel.mask, 0, 0);
  ox.globalCompositeOperation = "source-over";
  ox.drawImage(fx, 0, 0);
  return out;
}

function adjustDialog(kind: AdjustKind) {
  const d = doc;
  const layer = d?.layer();
  if (!d || !layer) return;
  const defs: Record<AdjustKind, [I18nKey, number, number, number][]> = {
    brightness: [["pt.adj.brightness", -100, 100, 0], ["pt.adj.contrast", -100, 100, 0]],
    hsl: [["pt.adj.hue", -180, 180, 0], ["pt.adj.saturation", -100, 200, 0], ["pt.adj.lightness", -100, 100, 0]],
    blur: [["pt.adj.radius", 0, 200, 4]],
    sharpen: [["pt.adj.amount", 0, 300, 60]],
    invert: [],
    desaturate: [],
    levels: [["pt.adj.inBlack", 0, 254, 0], ["pt.adj.gamma", 10, 990, 100], ["pt.adj.inWhite", 1, 255, 255], ["pt.adj.outBlack", 0, 255, 0], ["pt.adj.outWhite", 0, 255, 255]],
    threshold: [["pt.adj.level", 1, 255, 128]],
    posterize: [["pt.adj.levels", 2, 32, 6]],
    noise: [["pt.adj.amount", 0, 100, 12], ["pt.adj.colorNoise", 0, 100, 0]],
    mosaic: [["pt.adj.cell", 2, 200, 12]],
    vibrance: [["pt.adj.vibrance", -100, 100, 40]],
  };
  const vals = defs[kind].map((x) => x[3]);
  const update = () => {
    preview = { id: layer.id, canvas: adjusted(layer, kind, vals) };
    draw();
  };
  if (!defs[kind].length) {
    const out = adjusted(layer, kind, vals);
    d.push();
    d.layers[d.index(layer.id)] = { ...layer, canvas: out };
    d.touch();
    changed();
    return;
  }
  const rows = defs[kind].map(([label, min, max, def], i) => {
    const out = h("span", { class: "pt-val" }, String(def));
    const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value: def }) as HTMLInputElement;
    r.addEventListener("input", () => {
      vals[i] = +r.value;
      out.textContent = r.value;
      update();
    });
    return field(t(label), h("div", { class: "form-row" }, r, out));
  });
  let done = false;
  const dl = dialog(
    bare(`pt.adjust.${kind}` as I18nKey),
    h("div", { class: "form" }, ...rows),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            done = true;
            const out = adjusted(layer, kind, vals);
            preview = null;
            d.push();
            d.layers[d.index(layer.id)] = { ...layer, canvas: out };
            d.touch();
            dl.close();
            changed();
          },
        },
        t("dlg.ok"),
      ),
    ],
    () => {
      if (!done) {
        preview = null;
        draw();
      }
    },
  );
  dl.el.classList.add("pt-adjust-dlg");
  update();
}

// ---------------------------------------------------------- layers panel

/** layers picked in the panel with Ctrl / Shift (grouping, moving and merging take them all) */
let picked = new Set<string>();
/** a row was just dragged (its click is not a pick) */
let layerDragged = false;

function thumbOf(c: HTMLCanvasElement, d: PaintDoc, bg = "#bbb"): HTMLCanvasElement {
  const th = canvas(40, 30);
  const tx = ctx2d(th);
  const k = Math.min(40 / d.w, 30 / d.h);
  const x = (40 - d.w * k) / 2,
    y = (30 - d.h * k) / 2;
  tx.fillStyle = bg;
  tx.fillRect(x, y, d.w * k, d.h * k);
  tx.drawImage(c, x, y, d.w * k, d.h * k);
  return th;
}

/** Rows as the panel shows them, top first (folded groups hide their contents). */
function visibleOrder(): string[] {
  const d = doc!;
  const out: string[] = [];
  const walk = (parent: string | undefined) => {
    for (const l of [...d.kids(parent)].reverse()) {
      out.push(l.id);
      if (l.kind === "group" && !l.collapsed) walk(l.id);
    }
  };
  walk(undefined);
  return out;
}

/** Click on a layer row: picks it (Ctrl adds or removes, Shift picks a range). */
function pickLayer(l: Layer, e: MouseEvent, mask = false) {
  const d = doc!;
  if (e.ctrlKey || e.metaKey) {
    if (!picked.size) picked.add(d.active);
    if (picked.has(l.id) && picked.size > 1) picked.delete(l.id);
    else picked.add(l.id);
    d.active = picked.has(l.id) ? l.id : [...picked].pop()!;
  } else if (e.shiftKey) {
    const order = visibleOrder();
    const i = order.indexOf(d.active),
      j = order.indexOf(l.id);
    picked = new Set(order.slice(Math.min(i, j), Math.max(i, j) + 1));
    d.active = l.id;
  } else {
    picked = new Set([l.id]);
    d.active = l.id;
  }
  maskEdit = mask && !!d.layer()?.mask;
  maskView = maskView && maskEdit;
  quick = quick ?? null;
  chanEdit = null;
  changed();
  buildOptions();
}

/** A layer row: eye, clip arrow, fold / thumbnail / mask, name, badges; drag it to restack. */
function layerRow(l: Layer, depth: number): HTMLElement {
  const d = doc!;
  const on = l.id === d.active;
  const kids: (HTMLElement | SVGElement | null)[] = [
    h(
      "button",
      {
        class: "pt-eye",
        "aria-label": t("pt.toggleVisible"),
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          // Alt+click on an eye shows only that layer (and back)
          if (e.altKey) {
            const others = d.layers.filter((x) => x.id !== l.id && !x.kind && !d.ancestors(l).includes(x));
            const solo = others.some((x) => x.visible);
            d.push(t("pt.toggleVisible"));
            d.layers = d.layers.map((x) => (others.includes(x) ? { ...x, visible: !solo } : x.id === l.id ? { ...x, visible: true } : x));
            d.touch();
          } else d.setProps(l.id, { visible: !l.visible }, true, t("pt.toggleVisible"));
          changed();
        },
      },
      icon(l.visible ? "eye" : "eyeOff", 14),
    ),
  ];
  if (l.clip) kids.push(h("span", { class: "pt-lclip", title: t("pt.clipMask") }, icon("clipArrow", 12)));
  if (l.kind === "group") {
    kids.push(
      h(
        "button",
        {
          class: "pt-eye pt-fold",
          "aria-label": t(l.collapsed ? "pt.expand" : "pt.collapse"),
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            d.setProps(l.id, { collapsed: !l.collapsed }, false);
            renderLayers();
          },
        },
        icon(l.collapsed ? "chevronRight" : "chevronDown", 13),
      ),
      h("span", { class: `pt-lthumb pt-lgroup${l.board ? " board" : ""}` }, icon(l.board ? "frame" : "folder", 16)),
    );
  } else if (l.kind === "adjust") {
    kids.push(h("span", { class: "pt-lthumb pt-ladj", title: l.adj ? t(ADJ_LABEL[l.adj.kind]) : "" }, icon("contrast", 16)));
  } else {
    const th = thumbOf(l.canvas, d);
    th.className = `pt-lthumb${on && !maskEdit && l.mask ? " tgt" : ""}`;
    th.addEventListener("click", (e) => {
      if (layerDragged) return;
      e.stopPropagation();
      // Ctrl+click on a thumbnail: the layer's pixels as a selection
      if (e.ctrlKey || e.metaKey) return selectLayerPixels(l, e.shiftKey ? "add" : e.altKey ? "subtract" : "replace");
      pickLayer(l, e, false);
    });
    kids.push(th);
  }
  if (l.mask) {
    const mt = thumbOf(l.mask, d, "#000");
    mt.className = `pt-lthumb pt-lmask${on && (maskEdit || l.kind === "adjust") ? " tgt" : ""}${l.maskOff ? " off" : ""}`;
    mt.title = t("pt.mask.thumbHint");
    mt.addEventListener("click", (e) => {
      if (layerDragged) return;
      e.stopPropagation();
      if (e.shiftKey) {
        d.setProps(l.id, { maskOff: !l.maskOff }, true, t(l.maskOff ? "pt.mask.enable" : "pt.mask.disable"));
        return changed();
      }
      if (e.altKey) {
        maskView = !(maskView && d.active === l.id);
        d.active = l.id;
        maskEdit = true;
        return changed();
      }
      if (e.ctrlKey || e.metaKey) return selectFromGrey(l.mask!);
      pickLayer(l, e, true);
    });
    kids.push(mt);
  }
  kids.push(
    liveText(l) ? h("span", { class: "pt-ltext", title: t("pt.textLayer") }, icon("type", 12)) : null,
    l.smart ? h("span", { class: "pt-ltext", title: t("pt.smartObject") }, icon("smart", 12)) : null,
    liveVec(l) ? h("span", { class: "pt-ltext", title: t("pt.shapeLayer") }, icon("pen", 12)) : null,
    h("span", { class: "pt-lname" }, l.name),
    hasFx(l.fx)
      ? h(
          "button",
          {
            class: "pt-eye pt-lfx",
            title: t("ls.title"),
            "aria-label": t("ls.title"),
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              openStyle("blend", l.id);
            },
          },
          icon("fx", 13),
        )
      : null,
    l.blend !== "source-over" || l.opacity < 1 ? h("span", { class: "pt-lmeta" }, `${Math.round(l.opacity * 100)}%`) : null,
    l.lockAll || l.lockPos || l.lockAlpha ? h("span", { class: `pt-lmeta pt-lockmark${l.lockAll ? " all" : ""}`, title: t("pt.locks") }, icon("lock", 11)) : null,
  );
  const row = h(
    "div",
    {
      class: `pt-layer${on ? " on" : ""}${picked.has(l.id) && picked.size > 1 && !on ? " picked" : ""}${l.kind === "group" ? " group" : ""}`,
      style: `padding-left:${8 + depth * 16 + (l.clip ? 10 : 0)}px`,
      "data-id": l.id,
      onclick: (e: MouseEvent) => {
        if (layerDragged) return;
        pickLayer(l, e, l.kind === "adjust");
      },
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        if (!picked.has(l.id)) picked = new Set([l.id]);
        d.active = l.id;
        changed();
        showMenu(e.clientX, e.clientY, layerMenu());
      },
      ondblclick: async (e: MouseEvent) => {
        // double-click on the name renames; on an adjustment layer opens its settings; elsewhere the layer style
        if ((e.target as HTMLElement).closest(".pt-lname")) {
          const name = await askName(t("pt.renameLayer"), l.name, t("dlg.ok"), t("dlg.cancel"));
          if (name) {
            d.setProps(l.id, { name }, true, t("pt.renameLayer"));
            changed();
          }
          return;
        }
        if (l.kind === "adjust") return editAdjustLayer(l.id);
        if (l.kind === "fill") return editFillLayer(host, l.id);
        if ((e.target as HTMLElement).closest(".pt-lmask")) return maskDialog(l.id);
        openStyle("blend", l.id);
      },
    },
    ...kids,
  );
  // drag a row to restack: above / below another row, or into a group (its middle)
  row.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const sy = e.clientY;
    let dragging = false;
    let over: { el: HTMLElement; id: string; where: "above" | "below" | "inside" } | null = null;
    const clear = () => over && delete over.el.dataset.drop;
    const move = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientY - sy) > 6) {
        dragging = true;
        row.classList.add("dragging");
      }
      if (!dragging) return;
      clear();
      over = null;
      const tr = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest(".pt-layer") as HTMLElement | null;
      if (!tr || tr.dataset.id === l.id) return;
      const tgt = d.layer(tr.dataset.id!);
      if (!tgt) return;
      const r = tr.getBoundingClientRect();
      const k = (ev.clientY - r.top) / r.height;
      const where = tgt.kind === "group" && k > 0.28 && k < 0.72 ? "inside" : k < 0.5 ? "above" : "below";
      tr.dataset.drop = where;
      over = { el: tr, id: tgt.id, where };
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      row.classList.remove("dragging");
      clear();
      if (!dragging) return;
      layerDragged = true;
      setTimeout(() => (layerDragged = false), 50);
      if (over) {
        lastCmd = t("pt.restack");
        d.place(l.id, over.id, over.where);
        changed();
      }
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  });
  return row;
}

function renderLayers() {
  if (!layersEl) return;
  const d = doc;
  layerCtl.hidden = !d;
  if (!d) {
    layersEl.replaceChildren();
    renderSidePanels();
    return;
  }
  for (const id of [...picked]) if (!d.layer(id)) picked.delete(id);
  if (!d.layer()?.mask) maskEdit = false;
  const rows: HTMLElement[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const l of [...d.kids(parent)].reverse()) {
      rows.push(layerRow(l, depth));
      if (l.kind === "group" && !l.collapsed) walk(l.id, depth + 1);
    }
  };
  walk(undefined, 0);
  layersEl.replaceChildren(...rows);
  const l = d.layer();
  if (l) {
    opacityIn.value = String(Math.round(l.opacity * 100));
    opacityOut.textContent = `${opacityIn.value}%`;
    const pass = h("option", { value: "pass" }, t("blend.pass"));
    blendSel.querySelector('option[value="pass"]')?.remove();
    if (l.kind === "group") blendSel.prepend(pass);
    blendSel.value = l.kind === "group" && l.pass ? "pass" : l.blend;
    for (const [k, b] of lockBtns) b.classList.toggle("on", !!l[k]);
  }
  renderSidePanels();
}

let opacityIn: HTMLInputElement;
let opacityOut: HTMLElement;
let blendSel: HTMLSelectElement;

/** Layer → Layer style: the dialog for the active layer (or layer `id`), opened on `focus`. */
function openStyle(focus: FxKey | "blend", id = doc?.active) {
  const d = doc;
  if (!d || !id) return;
  finishText(true);
  d.active = id;
  layerStyleDialog(d, id, focus, () => draw(), () => changed());
}
let fxClip: LayerFx | null = null;
function styleMenu(): MenuItem[] {
  const d = doc;
  const l = d?.layer();
  return [
    { label: t("ls.blendingDots"), disabled: !l, run: () => openStyle("blend") },
    { sep: true },
    ...FX_KEYS.map((k): MenuItem => ({ label: t(FX_LABEL[k]), checked: !!l?.fx?.[k].on, disabled: !l, run: () => openStyle(k) })),
    { sep: true },
    { label: t("ls.copy"), disabled: !hasFx(l?.fx), run: () => (fxClip = JSON.parse(JSON.stringify(l!.fx))) },
    { label: t("ls.paste"), disabled: !l || !fxClip, run: () => (d!.setProps(l!.id, { fx: JSON.parse(JSON.stringify(fxClip)) }), changed()) },
    { label: t("ls.clear"), disabled: !l?.fx, run: () => (d!.setProps(l!.id, { fx: undefined }), changed()) },
  ];
}
/** The fx button under the layers: the effects menu, as in Photoshop. */
function fxBtn() {
  const b = iconButton("fx", t("ls.title"), () => {
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, styleMenu());
  });
  return b;
}

let lockBtns: ["lockAlpha" | "lockPos" | "lockAll", HTMLButtonElement][] = [];

function buildLayerPanel(): HTMLElement {
  layersEl = h("div", { class: "pt-layers" });
  opacityIn = h("input", { type: "range", class: "pt-range", min: 0, max: 100, step: 1, value: 100 }) as HTMLInputElement;
  opacityOut = h("span", { class: "pt-val" }, "100%");
  let recorded = false;
  opacityIn.addEventListener("pointerdown", () => (recorded = false));
  opacityIn.addEventListener("input", () => {
    const d = doc;
    if (!d) return;
    d.setProps(d.active, { opacity: +opacityIn.value / 100 }, !recorded, t("ls.opacity"));
    recorded = true;
    opacityOut.textContent = `${opacityIn.value}%`;
    draw();
  });
  opacityIn.addEventListener("change", () => {
    recorded = false;
    changed();
  });
  blendSel = select(BLENDS.map((b) => [b, t(BLEND_LABEL[b] ?? "blend.normal")]), "source-over", (v) => {
    const d = doc;
    if (!d) return;
    if (v === "pass") d.setProps(d.active, { pass: true }, true, t("ls.blendMode"));
    else d.setProps(d.active, { blend: v as Blend, pass: false }, true, t("ls.blendMode"));
    changed();
  });
  const btn = (ic: IconName, key: I18nKey, run: () => void) => iconButton(ic, t(key), () => doc && ((lastCmd = t(key)), run(), changed()));
  const lock = (k: "lockAlpha" | "lockPos" | "lockAll", ic: IconName, key: I18nKey) => {
    const b = iconButton(ic, t(key), () => {
      const d = doc;
      const l = d?.layer();
      if (!d || !l) return;
      d.setProps(l.id, { [k]: !l[k] }, true, t(key));
      changed();
    }, "pt-lockbtn");
    lockBtns.push([k, b]);
    return b;
  };
  const adjBtn = iconButton("contrast", t("pt.newAdjLayer"), () => {
    const r = adjBtn.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, newAdjMenu());
  });
  lockBtns = [];
  layerCtl = h(
    "div",
    { class: "pt-lctl" },
    h("div", { class: "pt-lrow" }, blendSel, h("div", { class: "pt-op" }, opacityIn, opacityOut)),
    h("div", { class: "pt-lrow pt-locks" }, h("span", { class: "pt-hint" }, t("pt.locks")), lock("lockAlpha", "squareSm", "pt.lockAlpha"), lock("lockPos", "move", "pt.lockPos"), lock("lockAll", "lock", "pt.lockAll")),
    h(
      "div",
      { class: "pt-lbtns" },
      btn("plus", "pt.newLayer", () => doc!.addLayer(doc!.makeLayer(t("pt.layerN", { n: doc!.layers.length + 1 })))),
      btn("folderPlus", "pt.newGroup", () => groupNow(false)),
      adjBtn,
      btn("mask", "pt.addMask", () => addMask(doc!.sel ? "revealSel" : "reveal")),
      fxBtn(),
      btn("merge", "pt.mergeDown", () => doc!.mergeDown()),
      btn("arrowUp", "pt.layerUp", () => doc!.moveLayer(doc!.active, 1)),
      btn("arrowDown", "pt.layerDown", () => doc!.moveLayer(doc!.active, -1)),
      btn("trash", "pt.deleteLayer", () => deleteLayers()),
    ),
  );
  return h("div", { class: "pt-panel pt-layerpanel" }, panelTabs([["layers", "layers", "pt.layers"], ["channels", "layers2", "pt.channels"], ["paths", "route", "pt.paths"]], "bottom"), layerCtl, layersEl, sideBottom);
}

// ---------------------------------------------------------- side panels: navigator, history, swatches / channels, paths

let sideTopBody: HTMLElement;
let sideBottom: HTMLElement;
let navCanvas: HTMLCanvasElement | null = null;
let navThumb: { rev: number; doc: PaintDoc | null; c: HTMLCanvasElement | null; k: number; ox: number; oy: number } = { rev: -1, doc: null, c: null, k: 1, ox: 0, oy: 0 };
/** the history row the history brush paints from (null = the oldest one kept) */
let histSrc: number | null = null;
/** the path the Paths panel has picked (pen and path tools edit it) */
let activePath: string | null = null;

type TopTab = "navigator" | "history" | "swatches";
type BottomTab = "layers" | "channels" | "paths";

/** A panel header with tabs (which one is open is remembered). */
function panelTabs(tabs: [string, IconName, I18nKey][], which: "top" | "bottom"): HTMLElement {
  const head = h("header", { class: "pt-panel-h pt-tabsh" });
  const paint = () =>
    head.replaceChildren(
      ...tabs.map(([id, ic, label]) =>
        h(
          "button",
          {
            class: `pt-ptab${(which === "top" ? O.sideTop : O.sideBottom) === id ? " on" : ""}`,
            onclick: () => {
              if (which === "top") O.sideTop = id as TopTab;
              else O.sideBottom = id as BottomTab;
              saveOpts();
              paint();
              renderSidePanels();
            },
          },
          icon(ic, 13),
          t(label),
        ),
      ),
    );
  paint();
  return head;
}

function renderSidePanels() {
  if (!sideTopBody || !sideBottom) return;
  const d = doc;
  // bottom: layers, channels or paths
  const lay = O.sideBottom === "layers";
  layersEl.hidden = !lay;
  layerCtl.hidden = !lay || !d;
  sideBottom.hidden = lay;
  if (O.sideBottom === "channels") sideBottom.replaceChildren(...channelsPanel());
  else if (O.sideBottom === "paths") sideBottom.replaceChildren(...pathsPanel());
  // top: navigator, history or swatches
  swatchesEl.hidden = O.sideTop !== "swatches";
  if (O.sideTop === "history") sideTopBody.replaceChildren(historyPanel());
  else if (O.sideTop === "navigator") {
    navCanvas ??= navigatorCanvas();
    sideTopBody.replaceChildren(navCanvas, navZoomRow());
    drawNavigator();
  } else sideTopBody.replaceChildren();
}

function historyPanel(): HTMLElement {
  const d = doc;
  if (!d) return h("div", { class: "pt-hint pt-pad" }, t("pt.noDoc"));
  const { done, undone } = d.history();
  const rows: HTMLElement[] = [];
  const row = (label: string, n: number, state: "past" | "now" | "future") =>
    h(
      "div",
      {
        class: `pt-hrow ${state}`,
        onclick: () => void stepHistory(n),
      },
      h(
        "button",
        {
          class: `pt-eye pt-hsrc${(histSrc ?? 0) === n ? " on" : ""}`,
          title: t("pt.histSource"),
          "aria-label": t("pt.histSource"),
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            histSrc = n;
            renderSidePanels();
          },
        },
        icon("brush", 11),
      ),
      h("span", { class: "pt-lname" }, label),
    );
  rows.push(row(t("pt.histOpen", { name: d.name }), 0, done.length === 0 ? "now" : "past"));
  done.forEach((lb, i) => rows.push(row(lb, i + 1, i === done.length - 1 ? "now" : "past")));
  undone.forEach((lb, i) => rows.push(row(lb, done.length + 1 + i, "future")));
  const box = h("div", { class: "pt-hist" }, ...rows);
  setTimeout(() => box.querySelector(".now")?.scrollIntoView({ block: "nearest" }), 0);
  return box;
}

function navigatorCanvas(): HTMLCanvasElement {
  const c = h("canvas", { class: "pt-nav" }) as HTMLCanvasElement;
  const go = (e: PointerEvent) => {
    const d = doc;
    if (!d || !navThumb.c) return;
    const r = c.getBoundingClientRect();
    const px = (e.clientX - r.left - navThumb.ox) / navThumb.k,
      py = (e.clientY - r.top - navThumb.oy) / navThumb.k;
    const v = view();
    // put the clicked point in the middle of the stage
    const [sx, sy] = toScreen([px, py]);
    v.x += stage.clientWidth / 2 - sx;
    v.y += stage.clientHeight / 2 - sy;
    draw();
  };
  c.addEventListener("pointerdown", (e) => {
    c.setPointerCapture(e.pointerId);
    go(e);
    const mv = (ev: PointerEvent) => go(ev);
    c.addEventListener("pointermove", mv);
    c.addEventListener("pointerup", () => c.removeEventListener("pointermove", mv), { once: true });
  });
  return c;
}
function navZoomRow(): HTMLElement {
  const z = doc ? view().zoom : 1;
  const r = h("input", { type: "range", class: "pt-range", min: -460, max: 415, step: 1, value: Math.round(Math.log2(z) * 100) }) as HTMLInputElement;
  const out = h("span", { class: "pt-val pt-navz" }, `${Math.round(z * 100)}%`);
  r.addEventListener("input", () => {
    if (!doc) return;
    zoomTo(Math.pow(2, +r.value / 100));
    out.textContent = `${Math.round(view().zoom * 100)}%`;
  });
  return h("div", { class: "pt-navrow" }, iconButton("line", t("pt.zoomOut"), () => doc && zoomCenter(0.8)), r, iconButton("plus", t("pt.zoomIn"), () => doc && zoomCenter(1.25)), out);
}
/** The navigator: the picture small, and a red box where the view is. */
function drawNavigator() {
  const c = navCanvas;
  if (!c || O.sideTop !== "navigator" || !c.isConnected) return;
  const W = c.clientWidth || 240,
    H = 150;
  const dpr = devicePixelRatio || 1;
  if (c.width !== Math.round(W * dpr)) c.width = Math.round(W * dpr);
  if (c.height !== Math.round(H * dpr)) c.height = Math.round(H * dpr);
  const x = ctx2d(c);
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.fillStyle = "#1a1a1a";
  x.fillRect(0, 0, W, H);
  const d = doc;
  if (!d) return;
  const k = Math.min((W - 8) / d.w, (H - 8) / d.h);
  const ox = (W - d.w * k) / 2,
    oy = (H - d.h * k) / 2;
  if (navThumb.rev !== d.rev || navThumb.doc !== d || !navThumb.c) {
    const th = smallPicture(d, Math.max(1, d.w * k * dpr), Math.max(1, d.h * k * dpr));
    navThumb = { rev: d.rev, doc: d, c: th, k, ox, oy };
  }
  navThumb.k = k;
  navThumb.ox = ox;
  navThumb.oy = oy;
  x.fillStyle = checkerPattern();
  x.fillRect(ox, oy, d.w * k, d.h * k);
  x.drawImage(navThumb.c!, ox, oy, d.w * k, d.h * k);
  // the view's corners in document space
  const cs = [[0, 0], [stage.clientWidth, 0], [stage.clientWidth, stage.clientHeight], [0, stage.clientHeight]].map(([sx, sy]) => toDocXY([sx, sy]));
  x.strokeStyle = "#ff3b30";
  x.lineWidth = 1.5;
  x.beginPath();
  cs.forEach(([px, py], i) => (i ? x.lineTo(ox + px * k, oy + py * k) : x.moveTo(ox + px * k, oy + py * k)));
  x.closePath();
  x.save();
  x.beginPath();
  x.rect(0, 0, W, H);
  x.restore();
  x.stroke();
  const zo = sideTopBody.querySelector(".pt-navz");
  if (zo) zo.textContent = `${Math.round(view().zoom * 100)}%`;
}

function channelsPanel(): HTMLElement[] {
  const d = doc;
  if (!d) return [h("div", { class: "pt-hint pt-pad" }, t("pt.noDoc"))];
  const fk = Math.min(40 / d.w, 30 / d.h);
  const flat = smallPicture(d, d.w * fk, d.h * fk);
  const chThumb = (ch: number) => {
    const th = canvas(40, 30);
    const tx = ctx2d(th);
    const k = fk;
    tx.drawImage(flat, (40 - d.w * k) / 2, (30 - d.h * k) / 2, d.w * k, d.h * k);
    if (ch >= 0) {
      const img = tx.getImageData(0, 0, 40, 30);
      for (let i = 0; i < img.data.length; i += 4) img.data[i] = img.data[i + 1] = img.data[i + 2] = img.data[i + ch];
      tx.putImageData(img, 0, 0);
    }
    th.className = "pt-lthumb";
    return th;
  };
  const all = chanShow.every(Boolean) && !chanEdit && !quick;
  const colorRow = (label: string, ch: number, key: string) => {
    const on = ch < 0 ? all : chanShow[ch] && !all && !chanEdit;
    return h(
      "div",
      {
        class: `pt-layer${on ? " on" : ""}`,
        onclick: () => {
          chanEdit = null;
          chanShow = ch < 0 ? [true, true, true] : ([0, 1, 2].map((i) => i === ch) as [boolean, boolean, boolean]);
          dropComp();
          changed();
        },
      },
      h(
        "button",
        {
          class: "pt-eye",
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            if (ch < 0) chanShow = [true, true, true];
            else {
              chanShow[ch] = !chanShow[ch];
              if (!chanShow.some(Boolean)) chanShow[ch] = true;
            }
            dropComp();
            changed();
          },
        },
        icon(ch < 0 ? (all ? "eye" : "eyeOff") : chanShow[ch] ? "eye" : "eyeOff", 14),
      ),
      chThumb(ch),
      h("span", { class: "pt-lname" }, label),
      h("span", { class: "pt-lmeta" }, key),
    );
  };
  // a CMYK or Lab document: its own channels, each shown alone on a click (they are views: painting edits the colour)
  const inkRow = (label: string, ch: number, key: string) => {
    const th = canvas(40, 30);
    const tx = ctx2d(th);
    const k = Math.min(40 / d.w, 30 / d.h);
    tx.drawImage(flat, (40 - d.w * k) / 2, (30 - d.h * k) / 2, d.w * k, d.h * k);
    if (ch >= 0) {
      const img = tx.getImageData(0, 0, 40, 30);
      colorView(d, img.data, { ...proofOpts(d), proof: false, gamut: false, ink: ch });
      tx.putImageData(img, 0, 0);
    }
    th.className = "pt-lthumb";
    const on = inkShow === ch && !chanEdit;
    return h(
      "div",
      { class: `pt-layer${on ? " on" : ""}`, onclick: () => ((chanEdit = null), (inkShow = ch), dropComp(), changed()) },
      h("span", { class: "pt-eye" }, icon(on || inkShow < 0 ? "eye" : "eyeOff", 14)),
      th,
      h("span", { class: "pt-lname" }, label),
      h("span", { class: "pt-lmeta" }, key),
    );
  };
  const rows =
    d.mode === "rgb"
      ? [colorRow("RGB", -1, "Ctrl+2"), colorRow(t("adj.red"), 0, "Ctrl+3"), colorRow(t("adj.green"), 1, "Ctrl+4"), colorRow(t("adj.blue"), 2, "Ctrl+5")]
      : modeChannels(d).map((label, i) => inkRow(label, i - 1, `Ctrl+${i + 2}`));
  if (quick) rows.push(h("div", { class: "pt-layer on" }, h("span", { class: "pt-eye" }, icon("eye", 14)), thumbOf(quick, d, "#000"), h("span", { class: "pt-lname" }, t("pt.quickMask"))));
  for (const c of d.channels) {
    const th = thumbOf(c.canvas, d, "#000");
    th.className = "pt-lthumb";
    rows.push(
      h(
        "div",
        {
          class: `pt-layer${chanEdit === c.id ? " on" : ""}`,
          onclick: (e: MouseEvent) => {
            if (e.ctrlKey || e.metaKey) return selectFromGrey(c.canvas, e.shiftKey ? "add" : e.altKey ? "subtract" : "replace");
            chanEdit = chanEdit === c.id ? null : c.id;
            changed();
          },
          ondblclick: async () => {
            const name = await askName(t("pt.renameChannel"), c.name, t("dlg.ok"), t("dlg.cancel"));
            if (name) {
              d.push(t("pt.renameChannel"));
              d.channels = d.channels.map((x) => (x.id === c.id ? { ...x, name } : x));
              changed();
            }
          },
        },
        h("span", { class: "pt-eye" }, icon(chanEdit === c.id ? "eye" : "eyeOff", 14)),
        th,
        h("span", { class: "pt-lname" }, c.name),
      ),
    );
  }
  const btn = (ic: IconName, key: I18nKey, run: () => void, off = false) => {
    const b = iconButton(ic, t(key), () => ((lastCmd = t(key)), run(), changed()));
    b.disabled = off;
    return b;
  };
  const cur = d.channels.find((x) => x.id === chanEdit);
  return [
    h("div", { class: "pt-layers" }, ...rows),
    h(
      "div",
      { class: "pt-lbtns pt-pad" },
      btn("marquee", "pt.loadSel", () => cur && selectFromGrey(cur.canvas), !cur),
      btn("save", "pt.saveSel", () => saveSelection(), !d.sel),
      btn("plus", "pt.newChannel", () => {
        d.push(t("pt.newChannel"));
        const c = { id: `ch${Date.now()}`, name: t("pt.alphaN", { n: d.channels.length + 1 }), canvas: greyCanvas(d.w, d.h, false) };
        d.channels = [...d.channels, c];
        chanEdit = c.id;
      }),
      btn("trash", "pt.deleteChannel", () => {
        d.push(t("pt.deleteChannel"));
        d.channels = d.channels.filter((x) => x.id !== chanEdit);
        chanEdit = null;
      }, !cur),
    ),
  ];
}
function saveSelection() {
  const d = doc;
  if (!d?.sel) return;
  d.push(t("pt.saveSel"));
  d.channels = [...d.channels, { id: `ch${Date.now()}`, name: t("pt.alphaN", { n: d.channels.length + 1 }), canvas: alphaToGrey(d.sel.mask) }];
  changed();
}

function pathsPanel(): HTMLElement[] {
  const d = doc;
  if (!d) return [h("div", { class: "pt-hint pt-pad" }, t("pt.noDoc"))];
  const rows = d.paths.map((p) => {
    const th = canvas(40, 30);
    const tx = ctx2d(th);
    const k = Math.min(40 / d.w, 30 / d.h);
    tx.fillStyle = "#ddd";
    tx.fillRect((40 - d.w * k) / 2, (30 - d.h * k) / 2, d.w * k, d.h * k);
    tx.setTransform(k, 0, 0, k, (40 - d.w * k) / 2, (30 - d.h * k) / 2);
    tx.fillStyle = "#444";
    tx.fill(subsPath(p.subs));
    th.className = "pt-lthumb";
    return h(
      "div",
      {
        class: `pt-layer${activePath === p.id ? " on" : ""}`,
        onclick: (e: MouseEvent) => {
          if (e.ctrlKey || e.metaKey) return pathToSelection(p, e.shiftKey ? "add" : e.altKey ? "subtract" : "replace");
          activePath = activePath === p.id ? null : p.id;
          draw();
          renderSidePanels();
        },
        ondblclick: async () => {
          const name = await askName(t("pt.renamePath"), p.work ? t("pt.pathN", { n: d.paths.length }) : p.name, t("dlg.ok"), t("dlg.cancel"));
          if (name) {
            d.push(t("pt.renamePath"));
            d.paths = d.paths.map((x) => (x.id === p.id ? { ...x, name, work: false } : x));
            changed();
          }
        },
      },
      th,
      h("span", { class: `pt-lname${p.work ? " pt-italic" : ""}` }, p.work ? t("pt.workPath") : p.name),
    );
  });
  const cur = d.paths.find((x) => x.id === activePath);
  const btn = (ic: IconName, key: I18nKey, run: () => void, off = false) => {
    const b = iconButton(ic, t(key), () => ((lastCmd = t(key)), run(), changed()));
    b.disabled = off;
    return b;
  };
  return [
    h("div", { class: "pt-layers" }, ...(rows.length ? rows : [h("div", { class: "pt-hint pt-pad" }, t("pt.pathsEmpty"))])),
    h(
      "div",
      { class: "pt-lbtns pt-pad" },
      btn("bucket", "pt.fillPath", () => cur && fillPath(cur), !cur),
      btn("brush", "pt.strokePath", () => cur && strokePath(cur), !cur),
      btn("marquee", "pt.pathToSel", () => cur && pathToSelection(cur), !cur),
      btn("route", "pt.selToPath", () => selectionToPath(), !d.sel),
      btn("plus", "pt.newPath", () => {
        d.push(t("pt.newPath"));
        const p = newPath(t("pt.pathN", { n: d.paths.length + 1 }));
        d.paths = [...d.paths, p];
        activePath = p.id;
      }),
      btn("trash", "pt.deletePath", () => {
        d.push(t("pt.deletePath"));
        d.paths = d.paths.filter((x) => x.id !== activePath);
        activePath = null;
      }, !cur),
    ),
  ];
}
function pathToSelection(p: PathData, op: "replace" | "add" | "subtract" | "intersect" = "replace") {
  const d = doc;
  if (!d || !p.subs.length) return;
  lastCmd = t("pt.pathToSel");
  let m = pathMask(subsPath(p.subs));
  if (O.feather > 0) m = feather(m, O.feather);
  d.select(m, O.feather > 0 ? null : subsPath(p.subs), op);
  changed();
}
function selectionToPath() {
  const d = doc;
  if (!d?.sel) return;
  const subs = maskToSubs(d.sel.mask, 1.5);
  if (!subs.length) return;
  d.push(t("pt.selToPath"));
  const p = { ...newPath(t("pt.workPath"), true), subs };
  d.paths = [...d.paths.filter((x) => !x.work), p];
  activePath = p.id;
  changed();
}
function fillPath(p: PathData) {
  const d = doc;
  const tg = paintable();
  if (!d || !tg) return;
  const c = canvas(d.w, d.h);
  const x = ctx2d(c);
  x.fillStyle = col(O.color);
  x.fill(subsPath(p.subs));
  clipToSelection(d, c);
  commitLayer(paintOnto(tg, c, 1, "source-over"));
  changed();
}
/** Paths panel → Stroke path: the current brush (or pencil, eraser…) along the path. */
function strokePath(p: PathData) {
  const d = doc;
  const tg = paintable();
  if (!d || !tg) return;
  const useTool: ToolId = BRUSH_TOOLS.has(tool) && (tool === "pencil" || tool === "eraser") ? tool : "brush";
  const b = brushOf(useTool);
  const st = canvas(d.w, d.h);
  for (const sp of p.subs) {
    const pts = flattenSub(sp, 24);
    if (pts.length < 2) continue;
    const eng = new StrokeEngine(b);
    let dabs = eng.to(pts[0], 1);
    for (const q of pts.slice(1)) dabs = dabs.concat(eng.to(q, 1));
    dabs = dabs.concat(eng.finish());
    paintDabs(ctx2d(st), b, dabs, useTool === "eraser" ? "#000000" : col(O.color), useTool === "pencil");
  }
  clipToSelection(d, st);
  commitLayer(paintOnto(tg, st, b.opacity / 100, useTool === "eraser" ? "destination-out" : greyTarget() ? "source-over" : b.blend));
  changed();
}

// ---------------------------------------------------------- masks, groups, clipping, adjustment layers

/** Adds a layer mask: show all, hide all, or show / hide the selection. */
function addMask(mode: "reveal" | "hide" | "revealSel" | "hideSel") {
  const d = doc;
  const l = d?.layer();
  if (!d || !l) return;
  if (l.mask) return toast(t("pt.mask.exists"), "error");
  let m: HTMLCanvasElement;
  if ((mode === "revealSel" || mode === "hideSel") && d.sel) {
    m = alphaToGrey(d.sel.mask);
    if (mode === "hideSel") m = runAdj(m, defaultAdj("invert"));
  } else m = greyCanvas(d.w, d.h, mode !== "hide");
  d.setProps(l.id, { mask: m, maskOff: false }, true, t("pt.addMask"));
  if (mode === "revealSel" || mode === "hideSel") d.select(null, null, "replace", false);
  maskEdit = true;
  changed();
}
function deleteMask(apply: boolean) {
  const d = doc;
  const l = d?.layer();
  if (!d || !l?.mask) return;
  if (apply && !l.kind) {
    const c = cloneCanvas(l.canvas);
    const g2 = ctx2d(c);
    g2.globalCompositeOperation = "destination-in";
    g2.drawImage(maskAlpha(l.mask), 0, 0);
    d.setProps(l.id, { canvas: c, mask: undefined, maskOff: undefined, text: undefined, textFor: undefined }, true, t("pt.mask.apply"));
  } else d.setProps(l.id, { mask: undefined, maskOff: undefined }, true, t("pt.mask.delete"));
  maskEdit = false;
  maskView = false;
  changed();
}
/** A grey mask or channel as the selection. */
function selectFromGrey(c: HTMLCanvasElement, op: "replace" | "add" | "subtract" | "intersect" = "replace") {
  const d = doc;
  if (!d) return;
  lastCmd = t("pt.loadSel");
  d.select(cloneCanvas(maskAlpha(c)), null, op);
  changed();
}
/** Mask properties (density, feather), as in Photoshop's Properties panel for masks. */
function maskDialog(id: string) {
  const d = doc;
  const l = d?.layer(id);
  if (!d || !l?.mask) return;
  const orig = l.mask;
  let density = 100,
    feath = 0;
  const make = () => {
    let m = orig;
    if (feath > 0) {
      m = canvas(d.w, d.h);
      const x = ctx2d(m);
      x.filter = `blur(${feath / 2}px)`;
      x.drawImage(orig, 0, 0);
      x.filter = "none";
    }
    if (density < 100) {
      const c = cloneCanvas(m);
      const x = ctx2d(c);
      x.globalCompositeOperation = "lighter";
      x.fillStyle = `rgba(255,255,255,${1 - density / 100})`;
      x.fillRect(0, 0, d.w, d.h);
      m = c;
    }
    return m;
  };
  const sl = (label: I18nKey, v: number, max: number, set: (x: number) => void) => {
    const r = h("input", { type: "range", class: "pt-range", min: 0, max, value: v }) as HTMLInputElement;
    const out = h("span", { class: "pt-val" }, String(v));
    r.addEventListener("input", () => {
      set(+r.value);
      out.textContent = r.value;
      preview = { id, canvas: make(), mask: true };
      draw();
    });
    return field(t(label), h("div", { class: "form-row" }, r, out));
  };
  let ok = false;
  const dl = dialog(t("pt.maskProps"), h("div", { class: "form" }, sl("pt.mask.density", 100, 100, (x) => (density = x)), sl("pt.featherRadius", 0, 250, (x) => (feath = x)),
    h("div", { class: "form-row" },
      h("button", { class: "btn btn-sm", onclick: () => { dl.close(); selectFromGrey(orig); } }, t("pt.loadSel")),
      h("button", { class: "btn btn-sm", onclick: () => { dl.close(); d.setProps(id, { mask: runAdj(orig, defaultAdj("invert")) }, true, t("pt.adjust.invert")); changed(); } }, t("pt.adjust.invert")),
    )), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { ok = true; const m = make(); preview = null; dl.close(); if (m !== orig) d.setProps(id, { mask: m }, true, t("pt.maskProps")); changed(); } }, t("dlg.ok")),
  ], () => { if (!ok) { preview = null; draw(); } });
}

function groupNow(fromPicked = true) {
  const d = doc;
  if (!d) return;
  const ids = fromPicked && picked.size > 1 ? [...picked] : fromPicked ? [d.active] : [];
  lastCmd = t("pt.newGroup");
  if (!ids.length) {
    d.addLayer(d.makeGroup(t("pt.groupN", { n: d.layers.filter((x) => x.kind === "group").length + 1 })));
  } else d.groupLayers(ids, t("pt.groupN", { n: d.layers.filter((x) => x.kind === "group").length + 1 }));
  picked = new Set([d.active]);
  changed();
}
function ungroupNow() {
  const d = doc;
  const l = d?.layer();
  if (!d || l?.kind !== "group") return;
  lastCmd = t("pt.ungroup");
  d.ungroup(l.id);
  changed();
}
function toggleClip() {
  const d = doc;
  const l = d?.layer();
  if (!d || !l) return;
  if (!l.clip && !d.kids(l.parent)[d.kids(l.parent).indexOf(l) - 1]) return toast(t("pt.clipNoBase"), "error");
  d.setProps(l.id, { clip: !l.clip }, true, t(l.clip ? "pt.releaseClip" : "pt.clipMask"));
  changed();
}
function deleteLayers() {
  const d = doc;
  if (!d) return;
  const ids = picked.size > 1 ? [...picked] : [d.active];
  lastCmd = t("pt.deleteLayer");
  d.push();
  for (const id of ids) d.removeLayer(id, false);
  picked = new Set([d.active]);
  changed();
}

function newAdjMenu(): MenuItem[] {
  return ADJ_KINDS.map((k) => ({ label: t(ADJ_LABEL[k]), disabled: !doc, run: () => newAdjustLayer(k) }));
}
/** Layer → New adjustment layer: a correction over everything below (masked to the selection, if any). */
function newAdjustLayer(kind: AdjKind) {
  const d = doc;
  if (!d) return;
  lastCmd = t(ADJ_LABEL[kind]);
  const l = d.makeAdjust(t(ADJ_LABEL[kind]).replace(/…$/, ""), defaultAdj(kind));
  if (d.sel) l.mask = alphaToGrey(d.sel.mask);
  if (d.layer()?.kind === "group" && d.layer()!.collapsed) l.parent = d.layer()!.parent;
  d.addLayer(l);
  if (d.sel) d.select(null, null, "replace", false);
  picked = new Set([l.id]);
  changed();
  editAdjustLayer(l.id);
}
/** The settings of an adjustment layer (live: the picture changes while sliders move). */
function editAdjustLayer(id: string) {
  const d = doc;
  const l = d?.layer(id);
  if (!d || !l?.adj) return;
  const orig = l.adj;
  adjDialog({
    title: t(ADJ_LABEL[l.adj.kind]).replace(/…$/, ""),
    adj: l.adj,
    source: () => below(id),
    onInput: (a) => {
      d.setProps(id, { adj: a }, false);
      draw();
    },
    onOk: (a) => {
      d.setProps(id, { adj: orig }, false);
      d.setProps(id, { adj: a }, true, t(ADJ_LABEL[a.kind]));
      changed();
    },
    onCancel: () => {
      d.setProps(id, { adj: orig }, false);
      changed();
    },
  });
}
/** What is under a layer (the histograms of its settings are drawn from it). */
function below(id: string): HTMLCanvasElement {
  const d = doc!;
  const c = canvas(d.w, d.h);
  const i = d.index(id);
  const hidden = d.layers.slice(i).map((x) => x.id);
  const saved = d.layers;
  d.layers = d.layers.map((x) => (hidden.includes(x.id) ? { ...x, visible: false } : x));
  d.compose(ctx2d(c));
  d.layers = saved;
  return c;
}

// ---------------------------------------------------------- tools and options

function setTool(id: ToolId) {
  finishText(true);
  if (xf && id !== tool) applyTransform();
  if (id !== tool) poly = null;
  if (tool === "crop" && id !== "crop") cropRect = null;
  tool = id;
  O.groupTool[toolDef(id).group] = id;
  renderTools();
  buildOptions();
  refreshBrushPanel();
  if (!PATH_TOOLS.has(id)) penSub = null;
  if (id !== "magnetic") mag = null;
  if (id !== "quickSel") qsKeep = false;
  setCursor();
  draw();
}
function setCursor() {
  const id = tool;
  cv.style.cursor = xf ? "move" : id === "hand" ? "grab" : id === "move" || id === "pathSelect" ? "default" : id === "zoom" ? "zoom-in" : id === "text" ? "text" : sized(id) ? "none" : id === "rotateView" ? "grab" : "crosshair";
}
/** Tools drawn as a brush outline with a size ([ and ] change it). */
const sized = (id: ToolId) => BRUSH_TOOLS.has(id) || id === "quickSel";
const groupTool = (grp: string): ToolId => {
  const id = O.groupTool[grp];
  return id && toolDef(id)?.group === grp ? id : TOOLS.find((x) => x.group === grp)!.id;
};
function renderTools() {
  for (const b of toolsEl.querySelectorAll<HTMLElement>("[data-group]")) {
    const grp = b.dataset.group!;
    const id = groupTool(grp);
    const def = toolDef(id);
    b.classList.toggle("on", def.group === toolDef(tool).group);
    if (b.dataset.tool !== id) {
      b.dataset.tool = id;
      b.replaceChildren(icon(def.icon));
      const title = `${t(def.label)} (${def.key})`;
      b.title = title;
      b.setAttribute("aria-label", title);
    }
  }
}
/** The tools of a toolbar group, as a menu beside its button. */
function groupMenu(grp: string, el: HTMLElement) {
  const r = el.getBoundingClientRect();
  showMenu(
    r.right + 4,
    r.top,
    TOOLS.filter((x) => x.group === grp).map((x) => ({ label: t(x.label), shortcut: x.key, checked: x.id === tool, run: () => setTool(x.id) })),
  );
}

function num(label: string, value: number, min: number, max: number, onInput: (v: number) => void, unit = "") {
  const out = h("span", { class: "pt-val" }, `${value}${unit}`);
  const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value }) as HTMLInputElement;
  r.addEventListener("input", () => {
    onInput(+r.value);
    out.textContent = `${r.value}${unit}`;
    saveOpts();
    draw();
    updatePanelPreview();
  });
  r.addEventListener("change", () => refreshBrushPanel());
  return h("label", { class: "pt-opt" }, h("span", {}, label), r, out);
}
function check(label: string, value: boolean, onChange: (v: boolean) => void) {
  const c = h("input", { type: "checkbox", class: "chk", checked: value }) as HTMLInputElement;
  c.addEventListener("change", () => {
    onChange(c.checked);
    saveOpts();
    refreshBrushPanel();
  });
  return h("label", { class: "pt-opt" }, c, h("span", {}, label));
}
function choice<T extends string | number>(label: string | null, items: [T, string][], value: T, onChange: (v: T) => void) {
  const s = select(items.map(([v, l]) => [String(v), l]), String(value), (v) => {
    onChange((typeof value === "number" ? +v : v) as T);
    saveOpts();
    buildOptions();
  });
  return h("label", { class: "pt-opt" }, label ? h("span", {}, label) : null, s);
}
function smallNum(label: string, value: number, min: number, max: number, onChange: (v: number) => void, unit = "") {
  const inp = h("input", { class: "inp sm pt-num", type: "number", min, max, value: Math.round(value * 10) / 10 }) as HTMLInputElement;
  inp.addEventListener("keydown", (e) => e.stopPropagation());
  inp.addEventListener("change", () => {
    onChange(Math.min(max, Math.max(min, +inp.value || 0)));
    saveOpts();
  });
  return h("label", { class: "pt-opt" }, h("span", {}, label), inp, unit ? h("span", { class: "pt-hint" }, unit) : null);
}
function toggleIcon(ic: IconName, label: string, on: boolean, flip: () => void) {
  return iconButton(ic, label, () => {
    flip();
    saveOpts();
    buildOptions();
    refreshBrushPanel();
  }, on ? "on pt-toggle" : "pt-toggle");
}

const SHAPES: [ShapeKind, IconName, I18nKey][] = [
  ["rect", "square", "pt.shape.rect"],
  ["rrect", "squircle", "pt.shape.rrect"],
  ["ellipse", "circle", "pt.shape.ellipse"],
  ["polygon", "hexagon", "pt.shape.polygon"],
  ["star", "star", "pt.shape.star"],
  ["line", "line", "pt.shape.line"],
  ["arrow", "arrow", "pt.shape.arrow"],
];
const GRADS: [GradType, I18nKey][] = [["linear", "pt.grad.linear"], ["radial", "pt.grad.radial"], ["angle", "pt.grad.angle"], ["reflected", "pt.grad.reflected"], ["diamond", "pt.grad.diamond"]];
const SAMPLE_SIZES: [number, () => string][] = [
  [1, () => t("pt.sample.point")],
  [3, () => t("pt.sample.avg", { n: 3 })],
  [5, () => t("pt.sample.avg", { n: 5 })],
  [11, () => t("pt.sample.avg", { n: 11 })],
  [31, () => t("pt.sample.avg", { n: 31 })],
];
const BRUSH_BLENDS: GlobalCompositeOperation[] = ["source-over", "destination-over", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "soft-light", "hard-light", "difference", "hue", "saturation", "color", "luminosity"];

/** Brush tools: preset picker, size, hardness and what the tool itself needs. */
function brushOptions(o: (HTMLElement | null)[]) {
  const b = B();
  const pv = strokePreview({ ...b, size: Math.min(b.size, 12) }, 54, 22, "#e6e6e6", tool === "pencil");
  pv.className = "pt-bpick-cv";
  const pick = h("button", { class: "pt-bpick", title: t("pt.brushPresets"), "aria-label": t("pt.brushPresets") }, pv, h("span", { class: "pt-bpick-size" }, String(b.size)), icon("chevronDown", 12));
  pick.addEventListener("click", () => {
    const r = pick.getBoundingClientRect();
    brushPopup(r.left, r.bottom + 4);
  });
  o.push(pick, num(t("pt.opt.size"), b.size, 1, 1000, (v) => (B().size = v), " px"));
  if (tool !== "pencil") o.push(num(t("pt.opt.hardness"), b.hardness, 0, 100, (v) => (B().hardness = v), "%"));
  if (tool === "brush" || tool === "pencil" || tool === "eraser" || tool === "clone" || tool === "colorReplace") {
    o.push(num(t("pt.opt.opacity"), b.opacity, 1, 100, (v) => (B().opacity = v), "%"), num(t("pt.opt.flow"), b.flow, 1, 100, (v) => (B().flow = v), "%"));
  }
  if (tool === "brush" || tool === "pencil")
    o.push(choice(t("pt.opt.mode"), BRUSH_BLENDS.map((m) => [m, t(BLEND_LABEL[m] ?? (m === "destination-over" ? "pt.blend.behind" : "blend.normal"))]), b.blend, (v) => (B().blend = v)));
  if (tool === "blur" || tool === "sharpen" || tool === "smudge") o.push(num(t("pt.opt.strength"), O.strength, 1, 100, (v) => (O.strength = v), "%"));
  if (tool === "dodge" || tool === "burn")
    o.push(
      choice(t("pt.opt.range"), [["shadows", t("pt.range.shadows")], ["midtones", t("pt.range.midtones")], ["highlights", t("pt.range.highlights")]], O.range, (v) => (O.range = v)),
      num(t("pt.opt.exposure"), O.exposure, 1, 100, (v) => (O.exposure = v), "%"),
    );
  if (tool === "sponge")
    o.push(
      choice(t("pt.opt.mode"), [["desaturate", t("pt.sponge.desaturate")], ["saturate", t("pt.sponge.saturate")]], O.spongeMode, (v) => (O.spongeMode = v)),
      num(t("pt.opt.flow"), b.flow, 1, 100, (v) => (B().flow = v), "%"),
    );
  if (tool === "heal" || tool === "remove") o.push(check(t("pt.opt.sampleAll"), O.healAll, (v) => (O.healAll = v)));
  if (tool === "clone" || tool === "healBrush") o.push(check(t("pt.opt.aligned"), O.cloneAligned, (v) => ((O.cloneAligned = v), (cloneOff = null))), check(t("pt.opt.sampleAll"), O.cloneAll, (v) => (O.cloneAll = v)));
  if (tool === "mixer") o.push(num(t("pt.opt.wet"), O.mixWet, 0, 100, (v) => (O.mixWet = v), "%"), num(t("pt.opt.load"), O.mixLoad, 0, 100, (v) => (O.mixLoad = v), "%"));
  if (tool === "bgEraser") o.push(num(t("pt.opt.tolerance"), O.bgTolerance, 1, 100, (v) => (O.bgTolerance = v), "%"), check(t("pt.opt.protectFg"), O.bgProtect, (v) => (O.bgProtect = v)));
  if (tool === "healBrush" || tool === "historyBrush" || tool === "mixer") o.push(num(t("pt.opt.opacity"), b.opacity, 1, 100, (v) => (B().opacity = v), "%"));
  o.push(num(t("pt.opt.smoothing"), b.smoothing, 0, 100, (v) => (B().smoothing = v), "%"));
  if (tool === "brush" || tool === "eraser" || tool === "clone") o.push(toggleIcon("droplet", t("pt.opt.airbrush"), b.airbrush, () => (B().airbrush = !B().airbrush)));
  o.push(toggleIcon("sliders", `${t("pt.brushSettings")} (F5)`, !!panelEl, () => toggleBrushPanel()));
  const hint: Partial<Record<ToolId, I18nKey>> = { clone: "pt.cloneHint", heal: "pt.healHint", colorReplace: "pt.colorReplaceHint", smudge: "pt.smudgeHint", healBrush: "pt.healBrushHint", historyBrush: "pt.historyBrushHint", mixer: "pt.mixerHint", bgEraser: "pt.bgEraserHint" };
  if (hint[tool]) o.push(h("span", { class: "pt-hint" }, t(hint[tool]!)));
}

function transformOptions(o: (HTMLElement | null)[]) {
  const x = xf!;
  o.push(h("div", { class: "pt-seg" }, ...XF_MODES.map(([m, ic, label]) => iconButton(ic, t(label), () => xfTurn((q) => setMode(q, m)), x.mode === m ? "on" : ""))));
  if (isAffine(x))
    o.push(
      smallNum("X", x.cx - Math.abs(x.w) / 2, -99999, 99999, (v) => xfTurn((q) => (q.cx = v + Math.abs(q.w) / 2)), "px"),
      smallNum("Y", x.cy - Math.abs(x.h) / 2, -99999, 99999, (v) => xfTurn((q) => (q.cy = v + Math.abs(q.h) / 2)), "px"),
      smallNum(t("pt.xfW"), (x.w / x.bw) * 100, -10000, 10000, (v) => xfTurn((q) => (q.w = (q.bw * v) / 100 || 1)), "%"),
      smallNum(t("pt.xfH"), (x.h / x.bh) * 100, -10000, 10000, (v) => xfTurn((q) => (q.h = (q.bh * v) / 100 || 1)), "%"),
      smallNum(t("pt.opt.angle"), (x.rot * 180) / Math.PI, -360, 360, (v) => xfTurn((q) => (q.rot = (v * Math.PI) / 180)), "°"),
    );
  o.push(
    iconButton("rotateCw", t("pt.rotateCw"), () => xfTurn((q) => turnXf(q, "cw"))),
    iconButton("flip", t("pt.flipH"), () => xfTurn((q) => turnXf(q, "flipH"))),
    iconButton("flipV", t("pt.flipV"), () => xfTurn((q) => turnXf(q, "flipV"))),
    iconButton("reset", t("pt.xfReset"), () => xfTurn(resetXf)),
    h("button", { class: "btn btn-sm primary", onclick: applyTransform }, icon("check", 13), t("pt.applyXf")),
    h("button", { class: "btn btn-sm", onclick: cancelTransform }, t("dlg.cancel")),
    h("span", { class: "pt-hint" }, t(x.mode === "warp" ? "pt.xfWarpHint" : x.mode === "free" ? "pt.xfHint" : "pt.xfShapeHint")),
  );
}

const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];
/** A setting of the text options: changes O, then the text being typed or the picked text layer. */
function textSet(fn: () => void) {
  fn();
  textOptsChanged();
  buildOptions();
}
function textNum(label: string, value: number, min: number, max: number, set: (v: number) => void, unit = "") {
  const inp = h("input", { class: "inp sm pt-num", type: "number", min, max, value: Math.round(value * 10) / 10 }) as HTMLInputElement;
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") inp.blur();
  });
  inp.addEventListener("change", () => textSet(() => set(Math.min(max, Math.max(min, +inp.value || 0)))));
  return h("label", { class: "pt-opt", title: label }, h("span", {}, label), inp, unit ? h("span", { class: "pt-hint" }, unit) : null);
}
/** A colour swatch that opens the colour picker (live while it is open). */
function textSwatch(label: string, get: () => string, set: (c: string) => void) {
  const b = h("button", { class: "pt-tswatch", title: label, "aria-label": label, style: `background:${get()}` });
  b.addEventListener("click", () => {
    const orig = get();
    openColorPicker({
      value: orig,
      title: label,
      anchor: b,
      onInput: (c) => {
        set(c);
        b.style.background = c;
        if (textBox) placeTextBox();
      },
      onDone: (c) => textSet(() => set(c)),
      onCancel: () => {
        set(orig);
        b.style.background = orig;
        if (textBox) placeTextBox();
      },
    });
  });
  return b;
}
/** Font picker: the font's name in its own face; the list (searchable) shows every installed font in its face. */
function fontPicker() {
  const b = h("button", { class: "pt-font", title: t("pt.opt.font"), style: `font-family:"${O.font}"` }, h("span", {}, O.font), icon("chevronDown", 12));
  b.addEventListener("click", async () => {
    const r = b.getBoundingClientRect();
    const fonts = await listFonts();
    const q = h("input", { class: "inp sm", placeholder: t("pt.fontSearch"), spellcheck: false }) as HTMLInputElement;
    const list = h("div", { class: "pt-fontlist" });
    const fill = () => {
      const f = q.value.trim().toLowerCase();
      list.replaceChildren(
        ...fonts
          .filter((n) => !f || n.toLowerCase().includes(f))
          .map((n) =>
            h(
              "button",
              {
                class: `pt-fontitem${n === O.font ? " on" : ""}`,
                style: `font-family:"${n}"`,
                onclick: () => {
                  closePop();
                  textSet(() => (O.font = n));
                },
              },
              n,
            ),
          ),
      );
    };
    q.addEventListener("input", fill);
    q.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") (list.firstElementChild as HTMLElement | null)?.click();
      if (e.key === "Escape") closePop();
    });
    fill();
    showPop(h("div", { class: "pt-pop pt-fontpop", tabindex: -1 }, q, list), r.left, r.bottom + 4);
    setTimeout(() => {
      q.focus();
      list.querySelector(".on")?.scrollIntoView({ block: "center" });
    });
  });
  return b;
}
/** Character panel (as in Photoshop): spacing, scale, outline. */
function charPanel(anchor: HTMLElement) {
  const r = anchor.getBoundingClientRect();
  const row = (...xs: HTMLElement[]) => h("div", { class: "pt-charrow" }, ...xs);
  const el = h(
    "div",
    { class: "pt-pop pt-charpop", tabindex: -1 },
    h("div", { class: "pt-pop-h" }, t("pt.character")),
    row(textNum(t("pt.opt.leading"), O.leading, 50, 400, (v) => (O.leading = v), "%"), textNum(t("pt.opt.tracking"), O.tracking, -500, 2000, (v) => (O.tracking = v))),
    row(textNum(t("pt.opt.vscale"), O.vscale, 10, 500, (v) => (O.vscale = v), "%"), textNum(t("pt.opt.hscale"), O.hscale, 10, 500, (v) => (O.hscale = v), "%")),
    row(textNum(t("pt.opt.outline"), O.textOutline, 0, 200, (v) => (O.textOutline = v), "px"), textSwatch(t("pt.outlineColor"), () => O.outlineColor, (c) => (O.outlineColor = c))),
    row(textNum(t("pt.opt.baseline"), O.baselineShift, -500, 500, (v) => (O.baselineShift = v), "px")),
    row(
      h("div", { class: "pt-seg" },
        iconButton("sup", t("pt.opt.sup"), () => textSet(() => (O.script = O.script === "sup" ? null : "sup")), O.script === "sup" ? "on pt-toggle" : "pt-toggle"),
        iconButton("sub", t("pt.opt.sub"), () => textSet(() => (O.script = O.script === "sub" ? null : "sub")), O.script === "sub" ? "on pt-toggle" : "pt-toggle"),
      ),
      check(t("pt.opt.smallCaps"), O.smallCaps, (v) => textSet(() => (O.smallCaps = v))),
      check(t("pt.opt.kerning"), !O.noKerning, (v) => textSet(() => (O.noKerning = !v))),
    ),
    h("div", { class: "pt-pop-h" }, t("ot.title")),
    otFeatures(),
    axesBox,
  );
  showPop(el, r.left, r.bottom + 4);
  void fontAxes(O.font).then((axes) => {
    if (!axes.length) return;
    const cur = parseTags(O.axes);
    axesBox.append(
      h("div", { class: "pt-pop-h" }, t("ot.axes")),
      ...axes.map((a) =>
        textNum(a.tag, cur[a.tag] ?? a.def, a.min, a.max, (v) => {
          const now = parseTags(O.axes);
          if (v === a.def) delete now[a.tag];
          else now[a.tag] = v;
          O.axes = tagsString(now);
        }),
      ),
    );
  });
}
const axesBox = h("div", { class: "pt-charrow pt-axes" });
/** The OpenType switches of the Character panel, and the stylistic sets. */
function otFeatures(): HTMLElement {
  axesBox.replaceChildren();
  const cur = parseTags(O.features);
  const set = (tag: string, on: boolean, dflt: boolean) => {
    const now = parseTags(O.features);
    if (on === dflt) delete now[tag];
    else now[tag] = on ? 1 : 0;
    O.features = tagsString(now);
  };
  const box = h(
    "div",
    { class: "pt-otgrid" },
    ...FEATURES.map((f) => {
      const on = cur[f.tag] !== undefined ? cur[f.tag] !== 0 : !!f.on;
      return check(t(f.label as I18nKey), on, (v) => textSet(() => set(f.tag, v, !!f.on)));
    }),
  );
  const ss = Object.keys(cur).find((k) => /^ss\d\d$/.test(k) && cur[k]);
  const sets: [string, string][] = [["", t("ot.ssNone")], ...Array.from({ length: 20 }, (_, i): [string, string] => [`ss${String(i + 1).padStart(2, "0")}`, t("ot.ss", { n: i + 1 })])];
  const sel = select(sets, ss ?? "", (v) =>
    textSet(() => {
      const now = parseTags(O.features);
      for (const k of Object.keys(now)) if (/^ss\d\d$/.test(k)) delete now[k];
      if (v) now[v] = 1;
      O.features = tagsString(now);
    }),
  );
  return h("div", {}, box, h("label", { class: "pt-opt" }, h("span", {}, t("ot.stylisticSet")), sel));
}
/** Paragraph panel: indents, spacing, hyphenation, vertical type. */
function paraPanel(anchor: HTMLElement) {
  const r = anchor.getBoundingClientRect();
  const row = (...xs: HTMLElement[]) => h("div", { class: "pt-charrow" }, ...xs);
  const el = h(
    "div",
    { class: "pt-pop pt-charpop", tabindex: -1 },
    h("div", { class: "pt-pop-h" }, t("pt.paragraph")),
    row(textNum(t("pt.para.indentL"), O.indentLeft, -2000, 2000, (v) => (O.indentLeft = v), "px"), textNum(t("pt.para.indentR"), O.indentRight, -2000, 2000, (v) => (O.indentRight = v), "px")),
    row(textNum(t("pt.para.before"), O.spaceBefore, 0, 2000, (v) => (O.spaceBefore = v), "px"), textNum(t("pt.para.after"), O.spaceAfter, 0, 2000, (v) => (O.spaceAfter = v), "px")),
    row(check(t("pt.para.hyphenate"), O.hyphenate, (v) => textSet(() => (O.hyphenate = v))), check(t("pt.para.vertical"), O.vertical, (v) => textSet(() => (O.vertical = v)))),
    h("div", { class: "pt-hint" }, t("pt.para.hint")),
  );
  showPop(el, r.left, r.bottom + 4);
}
function textOptions(o: (HTMLElement | null)[]) {
  // a picked text layer shows its own settings
  const td = !textBox ? liveText(doc?.layer()) : null;
  if (td) loadTextStyle(td);
  const tog = (ic: IconName, label: I18nKey, on: boolean, flip: () => void) => iconButton(ic, t(label), () => textSet(flip), on ? "on pt-toggle" : "pt-toggle");
  const charBtn = h("button", { class: "btn btn-sm", title: t("pt.character") }, icon("baseline", 13), t("pt.character"));
  charBtn.addEventListener("click", () => charPanel(charBtn));
  const paraBtn = h("button", { class: "btn btn-sm", title: t("pt.paragraph") }, icon("alignLeft", 13), t("pt.paragraph"));
  paraBtn.addEventListener("click", () => paraPanel(paraBtn));
  o.push(
    fontPicker(),
    h(
      "label",
      { class: "pt-opt", title: t("pt.opt.weight") },
      select(WEIGHTS.map((w) => [String(w), t(`pt.weight.${w}` as I18nKey)]), String(O.weight), (v) => textSet(() => (O.weight = +v))),
    ),
    textNum(t("pt.opt.fontSize"), O.fontSize, 1, 2000, (v) => (O.fontSize = v), "px"),
    h(
      "div",
      { class: "pt-seg" },
      tog("italic", "pt.opt.italic", O.italic, () => (O.italic = !O.italic)),
      tog("underline", "pt.opt.underline", O.underline, () => (O.underline = !O.underline)),
      tog("strike", "pt.opt.strike", O.strike, () => (O.strike = !O.strike)),
      tog("caps", "pt.opt.caps", O.caps, () => (O.caps = !O.caps)),
    ),
    h(
      "div",
      { class: "pt-seg" },
      ...(["left", "center", "right", "justify"] as TextAlign[]).map((a) =>
        tog(a === "left" ? "alignLeft" : a === "center" ? "alignCenter" : a === "right" ? "alignRight" : "wrap", `pt.align.${a}` as I18nKey, O.align === a, () => (O.align = a)),
      ),
    ),
    h("button", { class: "btn btn-sm", title: t("pt.warpText"), onclick: warpTextDialog }, icon("waves", 13), t("pt.warpText")),
    textSwatch(t("pt.textColor"), () => O.color, (c) => {
      O.color = c;
      renderColors();
    }),
    charBtn,
    paraBtn,
    h("button", { class: "btn btn-sm", title: t("ts.title"), onclick: () => textStylesPanel(textHost) }, icon("type", 13), t("ts.short")),
    h("span", { class: "pt-hint" }, t(td ? "pt.textEditHint" : "pt.textHint")),
  );
}

/** Shape layer settings in the options bar (fill, stroke, width) for the active vector layer. */
function vecOptions(o: (HTMLElement | null)[]) {
  const d = doc;
  const l = d?.layer();
  const v = liveVec(l);
  if (!d || !l || !v) return;
  const set = (patch: Partial<VecShape>, label: I18nKey) => {
    const nv = { ...liveVec(d.layer(l.id))!, ...patch };
    const c = renderVec(nv, d.w, d.h);
    d.setProps(l.id, { vec: nv, vecFor: c, canvas: c }, true, t(label));
    changed();
    buildOptions();
  };
  const sw = (label: I18nKey, get: string | null, put: (c: string | null) => void) => {
    const b = h("button", { class: "pt-tswatch", title: t(label), style: get ? `background:${get}` : "background:repeating-conic-gradient(#bbb 0 25%,#eee 0 50%) 0 0/8px 8px" });
    b.addEventListener("click", () => openColorPicker({ value: get ?? O.color, title: t(label), anchor: b, onInput: () => {}, onDone: (c) => put(c), onCancel: () => {} }));
    b.addEventListener("contextmenu", (e) => (e.preventDefault(), put(null)));
    return h("label", { class: "pt-opt" }, h("span", {}, t(label)), b);
  };
  o.push(
    h("span", { class: "pt-sep" }),
    sw("pt.opt.fill", v.fill, (c) => set({ fill: c }, "pt.opt.fill")),
    sw("pt.opt.stroke", v.stroke, (c) => set({ stroke: c }, "pt.opt.stroke")),
    num(t("pt.opt.strokeW"), v.strokeW, 0, 200, (x) => set({ strokeW: x }, "pt.opt.strokeW"), " px"),
    check(t("pt.opt.dashed"), !!v.dash, (x) => set({ dash: x }, "pt.opt.dashed")),
  );
}
/** Path buttons in the options bar: selection, fill, stroke. */
function pathButtons(o: (HTMLElement | null)[]) {
  const p = doc?.paths.find((x) => x.id === activePath) ?? doc?.paths.find((x) => x.work);
  if (!p || liveVec(doc?.layer()) && !activePath) return;
  o.push(
    h("button", { class: "btn btn-sm", onclick: () => pathToSelection(p) }, t("pt.pathToSel")),
    h("button", { class: "btn btn-sm", onclick: () => fillPath(p) }, t("pt.fillPath")),
    h("button", { class: "btn btn-sm", onclick: () => strokePath(p) }, t("pt.strokePath")),
  );
}

function buildOptions() {
  const o: (HTMLElement | null)[] = [h("span", { class: "pt-tool-name" }, t(xf ? "pt.freeTransform" : toolDef(tool).label).replace(/…$/, ""))];
  if (xf) {
    transformOptions(o);
    optsEl.replaceChildren(...o.filter((x): x is HTMLElement => !!x));
    return;
  }
  const featherOpt = () => num(t("pt.opt.feather"), O.feather, 0, 250, (v) => (O.feather = v), " px");
  if (BRUSH_TOOLS.has(tool)) brushOptions(o);
  else
    switch (tool) {
      case "fill":
      case "wand":
      case "magicEraser":
        o.push(num(t("pt.opt.tolerance"), O.tolerance, 0, 255, (v) => (O.tolerance = v)), check(t("pt.opt.contiguous"), O.contiguous, (v) => (O.contiguous = v)), check(t("pt.opt.sampleAll"), O.sampleAll, (v) => (O.sampleAll = v)));
        if (tool === "wand") o.push(featherOpt(), h("span", { class: "pt-hint" }, t("pt.selHint")));
        else o.push(num(t("pt.opt.opacity"), O.fillOpacity, 1, 100, (v) => (O.fillOpacity = v), "%"));
        break;
      case "eyedropper":
        o.push(choice(t("pt.opt.sampleSize"), SAMPLE_SIZES.map(([n, l]) => [n, l()]), O.sampleSize, (v) => (O.sampleSize = v)), check(t("pt.opt.sampleAll"), O.sampleAll, (v) => (O.sampleAll = v)), h("span", { class: "pt-hint" }, t("pt.pickHint")));
        break;
      case "gradient":
        o.push(
          h(
            "div",
            { class: "pt-seg" },
            ...GRADS.map(([id, label]) => h("button", { class: `btn btn-sm${O.gradType === id ? " on" : ""}`, onclick: () => ((O.gradType = id), saveOpts(), buildOptions()) }, t(label))),
          ),
          gradPicker(),
          check(t("pt.opt.toTransparent"), O.gradTransparent, (v) => ((O.gradTransparent = v), buildOptions())),
          check(t("pt.opt.reverse"), O.gradReverse, (v) => (O.gradReverse = v)),
          num(t("pt.opt.opacity"), O.fillOpacity, 1, 100, (v) => (O.fillOpacity = v), "%"),
        );
        break;
      case "shape": {
        o.push(
          h(
            "div",
            { class: "pt-seg" },
            ...SHAPES.map(([id, ic, label]) =>
              iconButton(ic, t(label), () => {
                O.shape = id;
                saveOpts();
                buildOptions();
              }, O.shape === id ? "on" : ""),
            ),
          ),
        );
        const closed = O.shape !== "line" && O.shape !== "arrow";
        if (closed) o.push(check(t("pt.opt.fill"), O.shapeFill, (v) => (O.shapeFill = v)), check(t("pt.opt.stroke"), O.shapeStroke, (v) => (O.shapeStroke = v)));
        if (O.shape === "rrect") o.push(num(t("pt.opt.radius"), O.radius, 0, 500, (v) => (O.radius = v), " px"));
        if (O.shape === "polygon" || O.shape === "star") o.push(num(t(O.shape === "star" ? "pt.opt.points" : "pt.opt.sides"), O.sides, 3, 24, (v) => (O.sides = v)));
        if (O.shape === "star") o.push(num(t("pt.opt.inner"), O.starInner, 5, 95, (v) => (O.starInner = v), "%"));
        o.push(num(t("pt.opt.strokeW"), O.strokeW, 1, 200, (v) => (O.strokeW = v), " px"));
        o.push(choice(t("pt.opt.shapeMode"), [["shape", t("pt.mode.shape")], ["path", t("pt.mode.path")], ["pixels", t("pt.mode.pixels")]], O.shapeMode, (v) => (O.shapeMode = v)));
        if (O.shapeMode === "pixels") o.push(check(t("pt.opt.newLayer"), O.shapeLayer, (v) => (O.shapeLayer = v)));
        vecOptions(o);
        break;
      }
      case "pen":
      case "freePen":
        o.push(choice(t("pt.opt.shapeMode"), [["path", t("pt.mode.path")], ["shape", t("pt.mode.shape")]], O.penMode, (v) => (O.penMode = v)));
        pathButtons(o);
        o.push(h("span", { class: "pt-hint" }, t(tool === "pen" ? "pt.penHint" : "pt.freePenHint")));
        break;
      case "pathSelect":
      case "directSelect":
        vecOptions(o);
        pathButtons(o);
        o.push(h("span", { class: "pt-hint" }, t(tool === "pathSelect" ? "pt.pathSelHint" : "pt.directHint")));
        break;
      case "quickSel": {
        const qb = brushOf("quickSel");
        o.push(num(t("pt.opt.size"), qb.size, 1, 1000, (v) => (brushOf("quickSel").size = v), " px"), check(t("pt.opt.sampleAll"), O.sampleAll, (v) => (O.sampleAll = v)), featherOpt());
        o.push(h("button", { class: "btn btn-sm", onclick: () => selectSubject(null) }, icon("subject", 13), t("pt.selectSubject")), h("button", { class: "btn btn-sm", onclick: selectAndMask }, t("pt.selectMask").replace(/…$/, "")), h("span", { class: "pt-hint" }, t("pt.quickSelHint")));
        break;
      }
      case "objectSel":
        o.push(h("button", { class: "btn btn-sm", onclick: () => selectSubject(null) }, icon("subject", 13), t("pt.selectSubject")), h("span", { class: "pt-hint" }, t("pt.objectSelHint")));
        break;
      case "magnetic":
        o.push(num(t("pt.opt.width"), O.magWidth, 1, 40, (v) => (O.magWidth = v), " px"), num(t("pt.opt.frequency"), O.magFreq, 5, 100, (v) => (O.magFreq = v)), featherOpt(), h("span", { class: "pt-hint" }, t("pt.magHint")));
        break;
      case "patch":
        o.push(choice(t("pt.opt.mode"), [["normal", t("pt.patch.normal")], ["content", t("pt.patch.content")]], O.patchMode, (v) => (O.patchMode = v)), h("span", { class: "pt-hint" }, t("pt.patchHint")));
        break;
      case "contentMove":
        o.push(choice(t("pt.opt.mode"), [["move", t("pt.cm.move")], ["extend", t("pt.cm.extend")]], O.cmMode, (v) => (O.cmMode = v)), h("span", { class: "pt-hint" }, t("pt.cmHint")));
        break;
      case "redEye":
        o.push(num(t("pt.opt.pupil"), O.redEyePupil, 1, 100, (v) => (O.redEyePupil = v), "%"), num(t("pt.opt.darken"), O.redEyeDarken, 1, 100, (v) => (O.redEyeDarken = v), "%"), h("span", { class: "pt-hint" }, t("pt.redEyeHint")));
        break;
      case "artboard":
        o.push(h("span", { class: "pt-hint" }, t("pt.artboardHint")));
        break;
      case "rotateView": {
        const deg = doc ? Math.round(((view().rot ?? 0) * 180) / Math.PI) : 0;
        o.push(num(t("ls.angle"), deg, -180, 180, (v) => doc && rotateView((v * Math.PI) / 180, true), "°"), h("button", { class: "btn btn-sm", onclick: () => doc && (rotateView(0, true), buildOptions()) }, t("pt.resetView")), h("span", { class: "pt-hint" }, t("pt.rotateHint")));
        break;
      }
      case "text":
        textOptions(o);
        break;
      case "crop":
        if (cropRect)
          o.push(
            h("span", { class: "pt-hint" }, `${cropRect[2]}×${cropRect[3]}`),
            h("button", { class: "btn btn-sm primary", onclick: () => applyCrop() }, icon("check", 13), t("pt.applyCrop")),
            h("button", { class: "btn btn-sm", onclick: () => ((cropRect = null), buildOptions(), draw()) }, t("dlg.cancel")),
          );
        else o.push(h("span", { class: "pt-hint" }, t("pt.cropHint")));
        break;
      case "marquee":
      case "ellipse":
        o.push(featherOpt(), choice(t("pt.opt.style"), [["normal", t("pt.mq.normal")], ["ratio", t("pt.mq.ratio")], ["size", t("pt.mq.size")]], O.mqStyle, (v) => (O.mqStyle = v)));
        if (O.mqStyle !== "normal") o.push(smallNum(t("seqdlg.width"), O.mqW, 1, 16384, (v) => (O.mqW = v)), smallNum(t("seqdlg.height"), O.mqH, 1, 16384, (v) => (O.mqH = v)));
        o.push(h("span", { class: "pt-hint" }, t("pt.selHint")));
        break;
      case "lasso":
        o.push(featherOpt(), h("span", { class: "pt-hint" }, t("pt.selHint")));
        break;
      case "polyLasso":
        o.push(featherOpt(), h("span", { class: "pt-hint" }, t("pt.polyHint")));
        break;
      case "move":
        o.push(
          check(t("pt.opt.autoSelect"), O.autoSelect, (v) => (O.autoSelect = v)),
          h("button", { class: "btn btn-sm", onclick: startTransform, title: "Ctrl+T" }, icon("scaling", 13), t("pt.freeTransform").replace(/…$/, "")),
          h("span", { class: "pt-hint" }, t("pt.moveHint")),
        );
        break;
    }
  optsEl.replaceChildren(...o.filter((x): x is HTMLElement => !!x));
}

// ---------------------------------------------------------- menus

/** Menu items that name the history step they make (the label becomes the step's name). */
function named(items: MenuItem[], path: string[] = []): MenuItem[] {
  return items.map((it) => ({
    ...it,
    run: it.run && (() => ((lastCmd = (it.label ?? "").replace(/…$/, "")), recordStep([...path, it.label ?? ""]), it.run!())),
    sub: it.sub && (() => named(it.sub!(), [...path, it.label ?? ""])),
  }));
}
function menu(label: I18nKey, items: () => MenuItem[]) {
  const b = h("button", { class: "pt-mtop" }, t(label));
  b.addEventListener("click", () => {
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, named(withKeys(items(), [t(label)]), [t(label)]));
  });
  return b;
}
const needDoc = () => !doc;

function fileMenu(): MenuItem[] {
  return [
    { label: t("pt.newDoc"), shortcut: "Ctrl+N", run: newDocDialog },
    { label: t("pt.openImage"), shortcut: "Ctrl+O", run: openImages },
    { label: t("pt.openPaint"), run: openPaintFile },
    { sep: true },
    { label: t("pt.save"), shortcut: "Ctrl+S", disabled: needDoc(), run: () => doc && saveDoc(doc).then(changed) },
    { label: t("pt.saveAs"), disabled: needDoc(), run: () => doc && saveDoc(doc, true).then(changed) },
    { label: t("pt.savePsd"), disabled: needDoc(), run: () => doc && savePsd(doc) },
    { label: t("pt.export"), shortcut: "Alt+Shift+Ctrl+E", disabled: needDoc(), run: () => doc && exportImage(doc) },
    { label: t("fmt.saveCopy") + "…", disabled: needDoc(), run: () => doc && exportOther(doc) },
    { label: t("an.export") + "…", disabled: needDoc(), run: () => doc && exportAnimation(doc) },
    { label: t("pt.exportAs"), shortcut: "Alt+Shift+Ctrl+W", disabled: needDoc(), run: exportAsDialog },
    { label: t("pt.exportLayers"), disabled: needDoc(), run: () => exportParts("layers") },
    { label: t("pt.exportBoards"), disabled: needDoc() || !doc!.layers.some((l) => l.board), run: () => exportParts("boards") },
    {
      label: t("pt.automate"),
      sub: () => [
        { label: t("pt.batch"), run: () => (openActions(), toast(t("pt.actPick"))) },
        { sep: true },
        { label: t("st.photomerge"), run: () => void multiOpen("photomerge") },
        { label: t("st.hdr"), run: () => void multiOpen("hdr") },
        { label: t("st.loadStack"), run: () => void multiOpen("stack") },
      ],
    },
    { label: t("sc.scripts"), sub: () => scriptsMenu(scriptHost) },
    { label: t("pt.print"), shortcut: "Ctrl+P", disabled: needDoc(), run: printDoc },
    { sep: true },
    { label: sendLabel(), shortcut: "Ctrl+Enter", disabled: needDoc(), run: () => doc && sendDoc(doc) },
    { label: t("pt.frameNew"), run: () => frameFromVideo(true) },
    { label: t("pt.frameLayer"), disabled: needDoc(), run: () => frameFromVideo(false) },
    { label: t("pt.placeImage"), disabled: needDoc(), run: async () => placeFiles(await pickImages(true)) },
  ];
}
function editMenu(): MenuItem[] {
  return [
    { label: t("edit.undo"), shortcut: "Ctrl+Z", disabled: !doc?.canUndo, run: () => void stepHistory("undo") },
    { label: t("edit.redo"), shortcut: "Ctrl+Shift+Z", disabled: !doc?.canRedo, run: () => void stepHistory("redo") },
    { sep: true },
    { label: t("pt.cut"), shortcut: "Ctrl+X", disabled: needDoc(), run: cut },
    { label: t("pt.copy"), shortcut: "Ctrl+C", disabled: needDoc(), run: () => copy(false) },
    { label: t("pt.copyMerged"), shortcut: "Ctrl+Shift+C", disabled: needDoc(), run: () => copy(true) },
    { label: t("pt.paste"), shortcut: "Ctrl+V", run: () => paste(false) },
    { label: t("pt.pasteNew"), shortcut: "Ctrl+Alt+V", run: () => paste(true) },
    { sep: true },
    { label: t("pt.freeTransform"), shortcut: "Ctrl+T", disabled: needDoc(), run: startTransform },
    { label: t("wp.puppet") + "…", disabled: needDoc(), run: () => warpLayer("puppet") },
    { label: t("sky.title") + "…", disabled: needDoc(), run: skyReplace },
    { label: t("st.autoAlign"), disabled: needDoc() || stackLayers().length < 2, run: autoAlign },
    { label: t("st.autoBlend"), disabled: needDoc() || stackLayers().length < 2, sub: () => [
      { label: t("st.blendPano"), run: () => autoBlend("pano") },
      { label: t("st.blendStack"), run: () => autoBlend("stack") },
    ] },
    { label: t("wp.perspective") + "…", disabled: needDoc(), run: () => warpLayer("perspective") },
    { label: t("wp.cas") + "…", shortcut: "Alt+Shift+Ctrl+C", disabled: needDoc(), run: () => warpLayer("cas") },
    { sep: true },
    { label: t("pt.fillPrimary"), shortcut: "Alt+Backspace", disabled: needDoc(), run: () => fillSelection(O.color) },
    { label: t("pt.fillSecondary"), shortcut: "Ctrl+Backspace", disabled: needDoc(), run: () => fillSelection(O.color2) },
    { label: t("pt.contentFill"), shortcut: "Shift+Backspace", disabled: !doc?.sel, run: contentFill },
    { label: t("caf.title") + "…", disabled: !doc?.sel, run: contentFillDialog },
    { label: t("pt.fill"), shortcut: "Shift+F5", disabled: needDoc(), run: fillDialog },
    { label: t("pt.strokeSel"), disabled: needDoc(), run: strokeDialog },
    { label: t("pt.definePattern"), disabled: needDoc(), run: definePattern },
    { label: t("pt.defineBrush"), disabled: needDoc(), run: defineBrush },
    { label: t("pt.importPresets"), run: () => importPresets(host) },
    { sep: true },
    { label: t("cm.assign"), disabled: needDoc(), run: () => profileDialog(doc!, false, () => (syncPicker(doc, O.proofKind), changed())) },
    { label: t("cm.convert"), disabled: needDoc(), run: () => profileDialog(doc!, true, () => (syncPicker(doc, O.proofKind), changed())) },
    { label: t("pt.clear"), shortcut: "Delete", disabled: needDoc(), run: clearSelection },
    { label: t("pf.purge"), run: purgeAll },
    { sep: true },
    { label: t("pt.brushSettings"), shortcut: "F5", checked: !!panelEl, run: () => toggleBrushPanel() },
    { label: t("ks.title") + "…", shortcut: "Alt+Shift+Ctrl+K", run: openShortcuts },
    { label: t("pf.title") + "…", shortcut: "Ctrl+K", run: openPrefs },
  ];
}
function selectMenu(): MenuItem[] {
  const off = !doc?.sel;
  return [
    { label: t("pt.selectAll"), shortcut: "Ctrl+A", disabled: needDoc(), run: () => (doc!.selectAll(), changed()) },
    { label: t("pt.deselect"), shortcut: "Ctrl+D", disabled: off, run: () => (doc!.select(null, null), changed()) },
    { label: t("pt.invertSel"), shortcut: "Ctrl+Shift+I", disabled: needDoc(), run: () => (doc!.invertSelection(), changed()) },
    { label: t("pt.selectLayerPixels"), disabled: needDoc(), run: () => selectLayerPixels() },
    { sep: true },
    { label: t("pt.selectSubject"), disabled: needDoc(), run: () => selectSubject(null) },
    { label: t("pt.colorRange"), disabled: needDoc(), run: colorRangeDialog },
    { label: t("pt.selectMask"), shortcut: "Alt+Ctrl+R", disabled: off, run: selectAndMask },
    { label: t("ai.refineHair"), disabled: off || !doc?.sel, run: refineHairNow },
    { sep: true },
    { label: t("pt.feather"), shortcut: "Shift+F6", disabled: off, run: () => modifySelection("feather") },
    { label: t("pt.modifySel"), disabled: off, sub: modifyMenu },
    { label: t("pt.grow"), disabled: off, run: () => growSimilar(false) },
    { label: t("pt.similar"), disabled: off, run: () => growSimilar(true) },
    { label: t("pt.transformSel"), disabled: off, run: transformSelection },
    { sep: true },
    { label: t("pt.quickMask"), shortcut: "Q", checked: !!quick, disabled: needDoc(), run: toggleQuickMask },
    { label: t("pt.saveSel"), disabled: off, run: saveSelection },
    { label: t("pt.loadSelDots"), disabled: needDoc() || !doc!.channels.length, sub: () => doc!.channels.map((c) => ({ label: c.name, run: () => selectFromGrey(c.canvas) })) },
    { sep: true },
    { label: t("pt.cropToSel"), disabled: off, run: () => applyCrop(doc!.sel!.bounds) },
  ];
}

function imageMenu(): MenuItem[] {
  return [
    { label: t("pt.adjustments"), disabled: needDoc(), sub: adjustSubmenu },
    { label: t("adj.autoTone"), shortcut: "Shift+Ctrl+L", disabled: needDoc(), run: () => quickAdjust("autoTone") },
    { label: t("adj.autoContrast"), shortcut: "Alt+Shift+Ctrl+L", disabled: needDoc(), run: () => quickAdjust("autoContrast") },
    { label: t("adj.autoColor"), shortcut: "Shift+Ctrl+B", disabled: needDoc(), run: () => quickAdjust("autoColor") },
    { sep: true },
    { label: t("pt.imageSize"), disabled: needDoc(), run: () => sizeDialog("image") },
    { label: t("pt.canvasSize"), disabled: needDoc(), run: () => sizeDialog("canvas") },
    { label: t("wp.perspCrop") + "…", disabled: needDoc(), run: perspectiveCrop },
    { sep: true },
    { label: t("pt.rotateCw"), disabled: needDoc(), run: () => rotate(90) },
    { label: t("pt.rotateCcw"), disabled: needDoc(), run: () => rotate(-90) },
    { label: t("pt.rotate180"), disabled: needDoc(), run: () => rotate(180) },
    { label: t("pt.flipH"), disabled: needDoc(), run: () => flipImage(true) },
    { label: t("pt.flipV"), disabled: needDoc(), run: () => flipImage(false) },
    { sep: true },
    { label: t("pt.flatten"), disabled: needDoc(), run: () => (doc!.flattenAll(), changed()) },
    {
      label: t("cm.mode"),
      disabled: needDoc(),
      sub: () => [
        { label: t("cm.modeRgb"), checked: doc?.mode === "rgb", run: () => (toRgbMode(doc!), (inkShow = -1), changed()) },
        { label: t("cm.modeCmyk"), checked: doc?.mode === "cmyk", run: () => busy(t("cm.converting"), () => (toCmyk(doc!, isPress(O.proofKind) ? O.proofKind : "coated"), (inkShow = -1), syncPicker(doc, O.proofKind), changed())) },
        { label: t("cm.modeLab"), checked: doc?.mode === "lab", run: () => (toLabMode(doc!), (inkShow = -1), changed()) },
        { label: t("pt.modeGrey"), run: toGreyscaleMode },
        { sep: true },
        { label: t("dp.bits8"), checked: doc?.depth !== 16, run: () => busy(t("dp.converting"), () => (doc!.setDepth(8, t("dp.bits8")), changed())) },
        { label: t("dp.bits16"), checked: doc?.depth === 16, run: () => busy(t("dp.converting"), () => (doc!.setDepth(16, t("dp.bits16")), changed())) },
      ],
    },
  ];
}
/** Image → Mode → Grayscale: every layer without colour. */
function toGreyscaleMode() {
  const d = doc;
  if (!d) return;
  d.push(t("pt.modeGrey"));
  d.layers = d.layers.map((l) => (l.kind ? l : { ...l, canvas: runAdj(l.canvas, { kind: "bw", v: [40, 60, 40, 60, 20, 80, 0, 0, 0] }), textFor: undefined, vecFor: undefined }));
  d.touch();
  changed();
}
function layerMenu(): MenuItem[] {
  const d = doc;
  return [
    { label: t("pt.newLayer"), shortcut: "Ctrl+Shift+N", disabled: !d, run: () => (d!.addLayer(d!.makeLayer(t("pt.layerN", { n: d!.layers.length + 1 }))), changed()) },
    { label: t("pt.newGroup"), disabled: !d, run: () => groupNow(false) },
    { label: t("pt.newAdjLayer"), disabled: !d, sub: newAdjMenu },
    { label: t("pt.fillLayer"), disabled: !d, sub: () => fillLayerMenu(host) },
    { label: t("pt.duplicateLayer"), shortcut: "Ctrl+J", disabled: !d, run: () => (d!.duplicateLayer(), changed()) },
    { label: t("pt.deleteLayer"), disabled: !d || d.layers.length < 2, run: deleteLayers },
    { sep: true },
    { label: t("pt.groupLayers"), shortcut: "Ctrl+G", disabled: !d, run: () => groupNow(true) },
    { label: t("pt.ungroup"), shortcut: "Shift+Ctrl+G", disabled: d?.layer()?.kind !== "group", run: ungroupNow },
    { label: t(d?.layer()?.clip ? "pt.releaseClip" : "pt.clipMask"), shortcut: "Alt+Ctrl+G", disabled: !d, run: toggleClip },
    {
      label: t("pt.layerMask"),
      disabled: !d,
      sub: () => {
        const l = d?.layer();
        return [
          { label: t("pt.mask.revealAll"), disabled: !!l?.mask, run: () => addMask("reveal") },
          { label: t("pt.mask.hideAll"), disabled: !!l?.mask, run: () => addMask("hide") },
          { label: t("pt.mask.revealSel"), disabled: !!l?.mask || !d?.sel, run: () => addMask("revealSel") },
          { label: t("pt.mask.hideSel"), disabled: !!l?.mask || !d?.sel, run: () => addMask("hideSel") },
          { label: t("pt.mask.fromPath"), disabled: !!l?.mask || !d?.paths.find((x) => x.id === activePath || x.work), run: () => {
            const p = d!.paths.find((x) => x.id === activePath) ?? d!.paths.find((x) => x.work)!;
            d!.setProps(l!.id, { mask: alphaToGrey(pathMask(subsPath(p.subs))), maskOff: false }, true, t("pt.mask.fromPath"));
            changed();
          } },
          { sep: true },
          { label: t(l?.maskOff ? "pt.mask.enable" : "pt.mask.disable"), disabled: !l?.mask, run: () => (d!.setProps(l!.id, { maskOff: !l!.maskOff }), changed()) },
          { label: t("pt.mask.apply"), disabled: !l?.mask || !!l.kind, run: () => deleteMask(true) },
          { label: t("pt.mask.delete"), disabled: !l?.mask, run: () => deleteMask(false) },
          { label: t("pt.maskProps"), disabled: !l?.mask, run: () => maskDialog(l!.id) },
        ];
      },
    },
    { label: t("pt.vmask"), disabled: !d, sub: () => vectorMaskMenu(host) },
    {
      label: t("pt.smartObject"),
      disabled: !d,
      sub: () => [
        { label: t("flt.convertSmart"), disabled: !isPixel(d?.layer()) || !!d?.layer()?.smart, run: convertToSmart },
        { label: t("pt.rasterizeLayer"), disabled: !d?.layer()?.smart, run: () => (d!.setProps(d!.active, { smart: undefined }), changed()) },
      ],
    },
    { label: t("pt.rasterizeLayer"), disabled: !(d?.layer()?.smart || liveVec(d?.layer()) || liveText(d?.layer())), run: () => (d!.setProps(d!.active, { smart: undefined, vec: undefined, vecFor: undefined, text: undefined, textFor: undefined }), changed()) },
    { sep: true },
    { label: t("pt.mergeDown"), shortcut: "Ctrl+E", disabled: !d, run: () => (d!.mergeDown() || toast(t("pt.cantMerge"), "error"), changed()) },
    { label: t("pt.mergeVisible"), shortcut: "Shift+Ctrl+E", disabled: !d, run: () => (d!.mergeVisible(), changed()) },
    {
      label: t("pt.renameLayer"),
      disabled: !d,
      run: async () => {
        const l = d!.layer()!;
        const name = await askName(t("pt.renameLayer"), l.name, t("dlg.ok"), t("dlg.cancel"));
        if (name) (d!.setProps(l.id, { name }), changed());
      },
    },
    { sep: true },
    { label: t("pt.layerViaCopy"), shortcut: "Ctrl+J", disabled: !d?.sel, run: () => layerVia(false) },
    { label: t("pt.layerViaCut"), shortcut: "Ctrl+Shift+J", disabled: !d?.sel, run: () => layerVia(true) },
    { label: t("pt.selectLayerPixels"), shortcut: "Ctrl+click", disabled: !d, run: () => selectLayerPixels() },
    { label: t("pt.lockAlpha"), shortcut: "/", checked: !!d?.layer()?.lockAlpha, disabled: !d, run: () => (d!.setProps(d!.active, { lockAlpha: !d!.layer()!.lockAlpha }), changed()) },
    { label: t("pt.lockPos"), checked: !!d?.layer()?.lockPos, disabled: !d, run: () => (d!.setProps(d!.active, { lockPos: !d!.layer()!.lockPos }), changed()) },
    { label: t("pt.lockAll"), checked: !!d?.layer()?.lockAll, disabled: !d, run: () => (d!.setProps(d!.active, { lockAll: !d!.layer()!.lockAll }), changed()) },
    { sep: true },
    { label: t("ls.title"), disabled: !d, sub: styleMenu },
    { label: t("pt.rasterizeText"), disabled: !liveText(d?.layer()), run: () => (d!.setProps(d!.active, { text: undefined, textFor: undefined }), changed()) },
    { sep: true },
    { label: t("pt.freeTransform"), shortcut: "Ctrl+T", disabled: !d, run: startTransform },
    { label: t("pt.flipLayerH"), disabled: !d, run: () => flipLayer(true) },
    { label: t("pt.flipLayerV"), disabled: !d, run: () => flipLayer(false) },
  ];
}
/** Pixels through a correction or filter, only inside the selection when there is one. */
function withinSel(orig: HTMLCanvasElement, out: HTMLCanvasElement): HTMLCanvasElement {
  const d = doc!;
  if (!d.sel) return out;
  clipToSelection(d, out);
  const o = cloneCanvas(orig);
  const x = ctx2d(o);
  x.globalCompositeOperation = "destination-out";
  x.drawImage(d.sel.mask, 0, 0);
  x.globalCompositeOperation = "source-over";
  x.drawImage(out, 0, 0);
  return o;
}

/** Image → Adjustments → (a correction): changes the target's pixels, previewed live. */
function imageAdjust(kind: AdjKind) {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  const label = t(ADJ_LABEL[kind]).replace(/…$/, "");
  if (kind === "invert") {
    lastCmd = label;
    commitLayer(withinSel(orig, runAdj(orig, defaultAdj("invert"))));
    return changed();
  }
  adjDialog({
    title: label,
    adj: defaultAdj(kind),
    source: () => orig,
    onInput: (a) => setPreview(withinSel(orig, runAdj(orig, a))),
    onOk: (a) => {
      preview = null;
      lastCmd = label;
      recordParams({ adj: { kind, json: JSON.stringify(a) } });
      commitLayer(withinSel(orig, runAdj(orig, a)));
      changed();
    },
    onCancel: () => {
      preview = null;
      draw();
    },
  });
}
/** One-click corrections: auto tone / contrast / colour, desaturate, equalize. */
function quickAdjust(kind: "autoTone" | "autoContrast" | "autoColor" | "desaturate" | "equalize") {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  const labels = { autoTone: "adj.autoTone", autoContrast: "adj.autoContrast", autoColor: "adj.autoColor", desaturate: "pt.adjust.desaturate", equalize: "adj.equalize" } as const;
  lastCmd = t(labels[kind]);
  let out: HTMLCanvasElement;
  if (kind === "desaturate") out = runAdj(orig, { kind: "hsl", v: [0, -100, 0, 0] });
  else if (kind === "equalize") out = equalize(orig);
  else out = runAdj(orig, autoLevels(orig, kind === "autoTone" ? "tone" : kind === "autoContrast" ? "contrast" : "color"));
  commitLayer(withinSel(orig, out));
  changed();
}
function shadowsHighlightsDialog() {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  const v = [35, 0, 30];
  let raf2 = 0;
  const upd = () => {
    cancelAnimationFrame(raf2);
    raf2 = requestAnimationFrame(() => setPreview(withinSel(orig, shadowsHighlights(orig, v[0], v[1], v[2]))));
  };
  let ok = false;
  const dl = dialog(t("adj.shadowsHighlights"), h("div", { class: "pt-adjbox" },
    slider(t("adj.shadows"), v[0], 0, 100, (x) => ((v[0] = x), upd())),
    slider(t("adj.highlights"), v[1], 0, 100, (x) => ((v[1] = x), upd())),
    slider(t("pt.adj.radius"), v[2], 1, 250, (x) => ((v[2] = x), upd())),
  ), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { ok = true; dl.close(); preview = null; lastCmd = t("adj.shadowsHighlights"); commitLayer(withinSel(orig, shadowsHighlights(orig, v[0], v[1], v[2]))); changed(); } }, t("dlg.ok")),
  ], () => { cancelAnimationFrame(raf2); if (!ok) { preview = null; draw(); } });
  dl.el.classList.add("pt-fxdialog", "pt-adjdlg");
  dragByHeader(dl.el);
  upd();
}

/** the last filter and its settings (Filter → Last filter) */
let lastFilter: { kind: FilterKind; v: number[]; choice: number } | null = null;
const fctx = () => ({ color: O.color, color2: O.color2 });
/** A filter's dialog with a live preview; on a smart object it becomes an editable smart filter. */
function filterDialog(kind: FilterKind, again = false, editId?: string) {
  const d = doc;
  if (!d) return;
  const def = FILTERS[kind];
  const l = d.layer();
  const smart = !!l?.smart && !greyTarget();
  const tg = smart ? l! : paintable();
  if (!tg) return;
  const label = t(def.label).replace(/…$/, "");
  const old = editId ? l!.smart!.filters.find((f) => f.id === editId) : null;
  const v = old ? old.v.slice(0, def.params.length) : lastFilter?.kind === kind ? [...lastFilter.v] : def.params.map((p) => p[3]);
  let choice = old ? old.v[old.v.length - 1] : lastFilter?.kind === kind ? lastFilter.choice : (def.choice?.[1][0][0] ?? 0);
  // a smart object filters the placed pixels plus the filters before this one
  const base = () => {
    if (!smart) return tg.canvas;
    const sm = l!.smart!;
    const upto = old ? sm.filters.slice(0, sm.filters.indexOf(old)) : sm.filters;
    return renderSmart({ ...sm, filters: upto }, d.w, d.h, fctx());
  };
  const orig = base();
  const result = () => withinSel(orig, runFilter(kind, orig, v, choice, fctx()));
  const commit = () => {
    lastFilter = { kind, v: [...v], choice };
    if (!again) recordParams({ filter: { ...lastFilter, v: [...v] } });
    lastCmd = label;
    preview = null;
    if (smart) {
      const sm = l!.smart!;
      const f = smartFilter(kind, v, choice);
      const filters = old ? sm.filters.map((x) => (x.id === old.id ? { ...f, id: old.id, on: old.on } : x)) : [...sm.filters, f];
      const ns = { ...sm, filters };
      d.setProps(l!.id, { smart: ns, canvas: renderSmart(ns, d.w, d.h, fctx()) });
    } else commitLayer(result());
    changed();
  };
  if (again || (!def.params.length && !def.choice)) return commit();
  let raf2 = 0;
  const upd = () => {
    cancelAnimationFrame(raf2);
    raf2 = requestAnimationFrame(() => {
      const r = result();
      if (smart) {
        preview = { id: l!.id, canvas: r };
        draw();
      } else setPreview(r);
    });
  };
  const rows: HTMLElement[] = def.params.map(([lb, min, max, , sc], i) => slider(t(lb), v[i], min, max, (x) => ((v[i] = x), upd()), sc ?? 1));
  if (def.choice) rows.unshift(field(t(def.choice[0]), select(def.choice[1].map(([n, k]) => [String(n), t(k)]), String(choice), (x) => ((choice = +x), upd()))));
  let ok = false;
  const dl = dialog(label, h("div", { class: "pt-adjbox" }, ...rows), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { ok = true; cancelAnimationFrame(raf2); dl.close(); commit(); } }, t("dlg.ok")),
  ], () => { cancelAnimationFrame(raf2); if (!ok) { preview = null; draw(); } });
  dl.el.classList.add("pt-fxdialog", "pt-adjdlg");
  dragByHeader(dl.el);
  upd();
}
function filterMenu(): MenuItem[] {
  const off = needDoc();
  return [
    { label: lastFilter ? t("flt.last", { name: t(FILTERS[lastFilter.kind].label).replace(/…$/, "") }) : t("flt.lastNone"), shortcut: "Ctrl+Alt+F", disabled: off || !lastFilter, run: () => lastFilter && filterDialog(lastFilter.kind, true) },
    { sep: true },
    { label: t("flt.convertSmart"), disabled: off || !isPixel(doc?.layer()) || !!doc?.layer()?.smart, run: convertToSmart },
    { label: t("cr.filter"), shortcut: "Shift+Ctrl+A", disabled: off, run: cameraRawFilter },
    { label: t("sc.plugins"), disabled: off, sub: pluginFilterMenu },
    { label: t("skin.title") + "…", disabled: off, run: skinSmoothing },
    { label: t("flt.liquify"), shortcut: "Shift+Ctrl+X", disabled: off, run: () => openLiquify() },
    { sep: true },
    ...FILTER_GROUPS.map(([grp, lb]): MenuItem => ({
      label: t(lb),
      disabled: off,
      sub: () => (Object.keys(FILTERS) as FilterKind[]).filter((k) => FILTERS[k].group === grp).map((k) => ({ label: t(FILTERS[k].label), run: () => filterDialog(k) })),
    })),
  ];
}
function adjustSubmenu(): MenuItem[] {
  const off = needDoc();
  const it = (k: AdjKind, shortcut?: string): MenuItem => ({ label: t(ADJ_LABEL[k]), shortcut, disabled: off, run: () => imageAdjust(k) });
  return [
    it("brightness"), it("levels", "Ctrl+L"), it("curves", "Ctrl+M"), it("exposure"),
    { sep: true },
    it("vibrance"), it("hsl", "Ctrl+U"), it("colorBalance", "Ctrl+B"), it("bw", "Alt+Shift+Ctrl+B"), it("photoFilter"), it("channelMixer"),
    { sep: true },
    it("invert", "Ctrl+I"), it("posterize"), it("threshold"), it("gradientMap"), it("selectiveColor"),
    { sep: true },
    { label: t("adj.shadowsHighlights"), disabled: off, run: shadowsHighlightsDialog },
    { label: t("pt.adjust.desaturate"), shortcut: "Shift+Ctrl+U", disabled: off, run: () => quickAdjust("desaturate") },
    { label: t("adj.equalize"), disabled: off, run: () => quickAdjust("equalize") },
  ];
}
function viewMenu(): MenuItem[] {
  const off = needDoc();
  const tog = (label: I18nKey, on: boolean, flip: () => void, shortcut?: string): MenuItem => ({ label: t(label), shortcut, checked: on, run: () => (flip(), saveOpts(), fitIfRulers(), draw()) });
  return [
    { label: t("pt.zoomIn"), shortcut: "Ctrl++", disabled: off, run: () => zoomCenter(1.25) },
    { label: t("pt.zoomOut"), shortcut: "Ctrl+-", disabled: off, run: () => zoomCenter(0.8) },
    { label: t("pt.fitScreen"), shortcut: "Ctrl+0", disabled: off, run: () => (fitView(doc!), draw()) },
    { label: t("pt.actualPixels"), shortcut: "Ctrl+1", disabled: off, run: () => zoomTo(1) },
    { label: t("pt.resetRotation"), shortcut: "Esc", disabled: off || !view().rot, run: () => rotateView(0, true) },
    { sep: true },
    {
      label: t("cm.proofSetup"),
      sub: () => [
        ...proofKinds().map(([id, name]): MenuItem => ({ label: name, checked: O.proofKind === id, run: () => ((O.proofKind = id), saveOpts(), syncPicker(doc, O.proofKind), draw()) })),
        { sep: true },
        { label: t("cm.paper"), checked: O.proofPaper, disabled: !isPress(O.proofKind), run: () => ((O.proofPaper = !O.proofPaper), saveOpts(), draw()) },
      ],
    },
    tog("pt.proofColors", O.proof, () => (O.proof = !O.proof), "Ctrl+Y"),
    tog("cm.gamut", O.gamut, () => (O.gamut = !O.gamut), "Shift+Ctrl+Y"),
    { sep: true },
    tog("pt.rulers", O.rulers, () => (O.rulers = !O.rulers), "Ctrl+R"),
    tog("pt.showGuides", O.showGuides, () => (O.showGuides = !O.showGuides), "Ctrl+;"),
    tog("pt.showGrid", O.showGrid, () => (O.showGrid = !O.showGrid), "Ctrl+'"),
    tog("pt.snap", O.snap, () => (O.snap = !O.snap), "Shift+Ctrl+;"),
    tog("pt.lockGuides", O.lockGuides, () => (O.lockGuides = !O.lockGuides), "Alt+Ctrl+;"),
    { label: t("pt.gridSize"), run: async () => { const n = await askNumber(t("pt.gridSize"), t("pt.gridSize"), O.gridSize, 2, 2000); if (n) { O.gridSize = n; O.showGrid = true; saveOpts(); draw(); } } },
    { sep: true },
    { label: t("pt.newGuide"), disabled: off, run: newGuideDialog },
    { label: t("pt.clearGuides"), disabled: off || !(doc!.guides.v.length + doc!.guides.h.length), run: () => { doc!.push(t("pt.clearGuides")); doc!.guides = { v: [], h: [] }; changed(); } },
    { sep: true },
    {
      label: t("pt.useGpu"),
      checked: O.gpu && gpuState.enabled,
      run: () => {
        O.gpu = !(O.gpu && gpuState.enabled);
        gpuState.enabled = O.gpu;
        saveOpts();
        if (O.gpu && !gpuUsable(1, 1)) toast(t("pt.gpuOff", { e: gpuState.error || "WebGL2" }), "error");
        dropComp();
        draw();
      },
    },
  ];
}
function fitIfRulers() {
  if (doc) doc.view && draw();
}
function windowMenu(): MenuItem[] {
  const tab = (top: boolean, id: string, label: I18nKey): MenuItem => ({
    label: t(label),
    checked: top ? O.sideTop === id : O.sideBottom === id,
    run: () => {
      if (top) O.sideTop = id as typeof O.sideTop;
      else O.sideBottom = id as typeof O.sideBottom;
      saveOpts();
      rebuildSide();
    },
  });
  return [
    tab(true, "navigator", "pt.navigator"), tab(true, "history", "pt.history"), tab(true, "swatches", "pt.colors"),
    { sep: true },
    tab(false, "layers", "pt.layers"), tab(false, "channels", "pt.channels"), tab(false, "paths", "pt.paths"),
    { sep: true },
    { label: t("pt.actions"), run: () => openActions() },
    { label: t("pt.newView"), disabled: !doc, run: openSecondView },
    { label: t("pt.comps"), run: () => toggleLayerComps(host) },
    { label: t("an.timeline"), checked: timelineOpen(), run: () => toggleTimeline(animHost) },
    { sep: true },
    { label: t("ws.workspace"), sub: () => workspaceMenu(layoutHost) },
    { label: t("pt.brushSettings"), shortcut: "F5", checked: !!panelEl, run: () => toggleBrushPanel() },
  ];
}
const animHost = { doc: () => doc, changed: () => changed(), draw: () => draw() };
/** Window → Workspace: the side panels' tabs and which floating panels are open. */
const layoutHost = {
  get: (): Layout => ({ sideTop: O.sideTop, sideBottom: O.sideBottom, panels: [panelEl ? "brush" : "", compsOpen() ? "comps" : "", timelineOpen() ? "timeline" : ""].filter(Boolean) }),
  set: (l: Layout) => {
    O.sideTop = l.sideTop as typeof O.sideTop;
    O.sideBottom = l.sideBottom as typeof O.sideBottom;
    saveOpts();
    rebuildSide();
    if (!!panelEl !== l.panels.includes("brush")) toggleBrushPanel();
    if (compsOpen() !== l.panels.includes("comps")) toggleLayerComps(host);
    if (timelineOpen() !== l.panels.includes("timeline")) toggleTimeline(animHost);
  },
};
function purgeAll() {
  for (const d of docs) d.purgeHistory();
  changed();
}
function openPrefs() {
  preferencesDialog({
    gpu: () => O.gpu !== false,
    setGpu: (on) => {
      O.gpu = on;
      gpuState.enabled = on;
      saveOpts();
      changed();
    },
    purge: purgeAll,
  });
}
/** Commands and tools for the shortcut editor (and for telling which built-in keys were moved). */
const keysHost = { menus: () => allMenus(), tools: () => TOOLS.map((x) => ({ id: x.id, label: t(x.label), key: x.key })) };
function openShortcuts() {
  shortcutsDialog(keysHost);
}
/** What scripts and plug-ins work with (File → Scripts, Filter → Plug-ins). */
const scriptHost: ScriptHost = {
  doc: () => doc,
  docs: () => docs,
  addDoc: (d) => addDoc(d),
  changed: () => changed(),
  menu: (path) => {
    const it = findItem(path);
    if (!it?.run || it.disabled) return false;
    it.run();
    return true;
  },
  commands: () => {
    const out: string[][] = [];
    const walk = (items: MenuItem[], path: string[]) => {
      for (const it of items) {
        if (!it.label || it.sep) continue;
        if (it.sub) walk(it.sub(), [...path, it.label]);
        else if (it.run) out.push([...path, it.label]);
      }
    };
    for (const [l, items] of allMenus()) walk(items(), [l]);
    return out;
  },
  commit: (d, id, c, label) => {
    const i = d.index(id);
    if (i < 0) return;
    d.push(label);
    d.layers[i] = { ...d.layers[i], canvas: c };
    d.touch();
    changed();
  },
};
function convertToSmart() {
  const d = doc;
  const l = d?.layer();
  if (!d || !l || !isPixel(l) || l.smart) return;
  const sm = toSmart(l);
  if (!sm) return toast(t("pt.xfEmpty"), "error");
  d.setProps(l.id, { smart: sm, text: undefined, textFor: undefined }, true, t("flt.convertSmart"));
  changed();
}
function smartFilterRows(l: Layer, depth: number): HTMLElement[] {
  const d = doc!;
  const sm = l.smart;
  if (!sm?.filters.length) return [];
  const upd = (filters: SmartFilter[], label: string) => {
    const ns = { ...sm, filters };
    d.setProps(l.id, { smart: ns, canvas: renderSmart(ns, d.w, d.h, fctx()) }, true, label);
    changed();
  };
  return [
    h("div", { class: "pt-sfhead", style: `padding-left:${40 + depth * 16}px` }, icon("smart", 11), t("flt.smartFilters")),
    ...[...sm.filters].reverse().map((f) =>
      h(
        "div",
        { class: "pt-sfrow", style: `padding-left:${40 + depth * 16}px`, ondblclick: () => ((d.active = l.id), filterDialog(f.kind as FilterKind, false, f.id)) },
        h("button", { class: "pt-eye", onclick: () => upd(sm.filters.map((x) => (x.id === f.id ? { ...x, on: !x.on } : x)), t("pt.toggleVisible")) }, icon(f.on ? "eye" : "eyeOff", 12)),
        h("span", { class: "pt-lname" }, t(FILTERS[f.kind as FilterKind]?.label ?? "flt.lastNone").replace(/…$/, "")),
        h("button", { class: "pt-eye", title: t("pt.delete"), onclick: () => upd(sm.filters.filter((x) => x.id !== f.id), t("pt.delete")) }, icon("x", 12)),
      ),
    ),
  ];
}

/** Edit → Fill: foreground, background, a colour, a pattern, content-aware, history, black, grey or white. */
function fillDialog() {
  const d = doc;
  const tg = paintable();
  if (!d || !tg) return;
  const what = select([
    ["fg", t("pt.fill.fg")], ["bg", t("pt.fill.bg")], ["pattern", t("pt.fill.pattern")], ["content", t("pt.contentFill")],
    ["history", t("pt.history")], ["black", t("pt.fill.black")], ["grey", t("pt.fill.grey")], ["white", t("pt.fill.white")],
  ], d.sel ? "content" : "fg", () => {});
  const blendS = select(BLENDS.map((b) => [b, t(BLEND_LABEL[b] ?? "blend.normal")]), "source-over", () => {});
  const opIn = h("input", { class: "inp sm", type: "number", min: 1, max: 100, value: 100 }) as HTMLInputElement;
  const keep = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  const pats = h("div", { class: "pt-pats" });
  let pat = patterns[0]?.id ?? null;
  const drawPats = () => pats.replaceChildren(...patterns.map((p) => {
    const b = h("button", { class: `pt-pat${p.id === pat ? " on" : ""}`, title: p.name, onclick: () => ((pat = p.id), drawPats()) });
    b.style.backgroundImage = `url(${p.url})`;
    return b;
  }), ...(patterns.length ? [] : [h("span", { class: "pt-hint" }, t("pt.noPatterns"))]));
  drawPats();
  const dl = dialog(t("pt.fill").replace(/…$/, ""), h("div", { class: "form" }, field(t("pt.fill.contents"), what), pats, field(t("ls.blendMode"), blendS), field(t("ls.opacity"), h("div", { class: "form-row" }, opIn, h("span", { class: "pt-hint" }, "%"))), h("label", { class: "check-line" }, keep, h("span", {}, t("pt.lockAlpha")))), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", {
      class: "btn primary",
      onclick: () => {
        dl.close();
        lastCmd = t("pt.fill").replace(/…$/, "");
        const k = what.value;
        if (k === "content") return contentFill();
        let c = canvas(d.w, d.h);
        const x = ctx2d(c);
        if (k === "pattern") {
          const p = patterns.find((q) => q.id === pat);
          if (!p) return toast(t("pt.noPatterns"), "error");
          x.fillStyle = x.createPattern(p.canvas, "repeat")!;
        } else if (k === "history") {
          const past = d.pastCanvas(tg.id, histSrc ?? 0);
          if (!past) return toast(t("pt.histNoSource"), "error");
          x.drawImage(past, 0, 0);
        } else x.fillStyle = col(k === "fg" ? O.color : k === "bg" ? O.color2 : k === "black" ? "#000000" : k === "white" ? "#ffffff" : "#808080");
        if (k !== "history") x.fillRect(0, 0, d.w, d.h);
        c = clipToSelection(d, c);
        commitLayer(paintOnto(tg, c, Math.min(100, Math.max(1, +opIn.value)) / 100, blendS.value as GlobalCompositeOperation, keep.checked || !!tg.lockAlpha));
        changed();
      },
    }, t("dlg.ok")),
  ]);
}

/** Edit → Define brush preset: the selected pixels (dark = paint, as in Photoshop) become a brush tip. */
async function defineBrush() {
  const r = copySelection(true);
  if (!r) return;
  const name = await askName(t("pt.defineBrush").replace(/…$/, ""), t("pt.brushN", { n: customTips.size + 1 }), t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  // dark and opaque pixels paint: grey = 255 - luminance, times alpha
  const g0 = canvas(r.c.width, r.c.height);
  const x = ctx2d(g0);
  const img = ctx2d(r.c).getImageData(0, 0, r.c.width, r.c.height);
  for (let i = 0; i < img.data.length; i += 4) {
    const L = img.data[i] * 0.299 + img.data[i + 1] * 0.587 + img.data[i + 2] * 0.114;
    const v = (255 - L) * (img.data[i + 3] / 255);
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  const tip = addCustomTip(name, g0);
  if (BRUSH_TOOLS.has(tool)) B().tip = tip;
  else brushOf("brush").tip = tip;
  saveOpts();
  refreshBrushPanel();
  buildOptions();
  toast(t("pt.brushDefined", { name }));
}
/** Imports the sampled brushes of Photoshop .abr files as tips. */
async function importAbr() {
  const r = await open({ multiple: true, filters: [{ name: "Photoshop brushes", extensions: ["abr"] }] });
  const files = !r ? [] : Array.isArray(r) ? r : [r];
  let n = 0;
  for (const f of files) {
    try {
      const res = await fetch(fileUrl(f));
      const tips = readAbr(new Uint8Array(await res.arrayBuffer()));
      const base = f.split(/[\\/]/).pop()!.replace(/\.abr$/i, "");
      tips.forEach((c, i) => addCustomTip(`${base} ${i + 1}`, c));
      n += tips.length;
    } catch (e) {
      toast(String(e), "error");
    }
  }
  if (files.length) toast(n ? t("pt.abrImported", { n }) : t("pt.abrNone"), n ? "info" : "error");
  refreshBrushPanel();
}

/** patterns defined with Edit → Define Pattern (kept between sessions) */
const patterns: { id: string; name: string; canvas: HTMLCanvasElement; url: string }[] = [];
try {
  for (const p of JSON.parse(localStorage.getItem("nv.paint.patterns") ?? "[]") as { id: string; name: string; url: string }[]) {
    const img = new Image();
    const c = canvas(1, 1);
    img.onload = () => {
      c.width = img.width;
      c.height = img.height;
      ctx2d(c).drawImage(img, 0, 0);
    };
    img.src = p.url;
    patterns.push({ ...p, canvas: c });
    fxPatterns.set(p.id, c);
  }
} catch {}
/** Adds a pattern to the library (Define Pattern, presets, Photoshop files); the same id is kept once. */
function addPattern(id: string, name: string, c: HTMLCanvasElement, quiet = true) {
  fxPatterns.set(id, c);
  if (patterns.some((p) => p.id === id)) return;
  patterns.push({ id, name, canvas: c, url: c.toDataURL("image/png") });
  try {
    localStorage.setItem("nv.paint.patterns", JSON.stringify(patterns.map(({ id, name, url }) => ({ id, name, url }))));
  } catch {
    if (!quiet) toast(t("pt.patternNoRoom"), "error");
  }
}
psdHooks.pattern = (id, name, c) => addPattern(id, name, c);
const host: Host = {
  doc: () => doc,
  changed: () => changed(),
  path: () => (doc?.paths.find((x) => x.id === activePath) ?? doc?.paths.find((x) => x.work))?.subs ?? null,
  colors: () => [O.color, O.color2],
  addPattern: (id, name, c) => addPattern(id, name, c),
  importAbr: (bytes, base) => {
    const tips = readAbr(bytes);
    tips.forEach((c, i) => addCustomTip(`${base} ${i + 1}`, c));
    refreshBrushPanel();
    return tips.length;
  },
  selMask: () => (doc?.sel ? alphaToGrey(doc.sel.mask) : null),
};
async function definePattern() {
  const r = copySelection(true);
  if (!r) return;
  if (r.c.width * r.c.height > 1024 * 1024) return toast(t("pt.patternTooBig"), "error");
  const name = await askName(t("pt.definePattern").replace(/…$/, ""), t("pt.patternN", { n: patterns.length + 1 }), t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  addPattern(`pat${Date.now()}`, name, r.c, false);
  toast(t("pt.patternSaved", { name }));
}

/** Select → Color Range: pixels near a sampled colour (click the picture), with fuzziness. */
function colorRangeDialog() {
  const d = doc;
  if (!d) return;
  const flat = d.flatten();
  const px = flat.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, d.w, d.h).data;
  let color = rgbOf(O.color);
  let fuzz = 40;
  let mode = "sampled";
  const pv = canvas(200, Math.max(1, Math.round((200 * d.h) / d.w)));
  pv.className = "pt-crprev";
  const build = (): HTMLCanvasElement => {
    const m = canvas(d.w, d.h);
    const mx = ctx2d(m);
    const img = mx.createImageData(d.w, d.h);
    const o = img.data;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i],
        g2 = px[i + 1],
        b = px[i + 2];
      let k = 0;
      if (mode === "sampled") {
        const dist = Math.hypot(r - color[0], g2 - color[1], b - color[2]);
        k = Math.max(0, 1 - dist / (fuzz * 2.2 + 1));
      } else {
        const L = 0.299 * r + 0.587 * g2 + 0.114 * b;
        const mx2 = Math.max(r, g2, b),
          mn = Math.min(r, g2, b);
        if (mode === "highlights") k = Math.min(1, Math.max(0, (L - 170) / 40));
        else if (mode === "shadows") k = Math.min(1, Math.max(0, (85 - L) / 40));
        else if (mode === "midtones") k = Math.max(0, 1 - Math.abs(L - 128) / 60);
        else if (mode === "skin") k = r > 95 && g2 > 40 && b > 20 && r > g2 && r > b && r - Math.min(g2, b) > 15 ? 1 : 0;
        else {
          const hues: Record<string, [number, number]> = { reds: [-20, 20], yellows: [40, 80], greens: [90, 150], cyans: [160, 200], blues: [210, 260], magentas: [280, 330] };
          const [h0, h1] = hues[mode];
          let hh = 0;
          const dd = mx2 - mn;
          if (dd > 20) {
            hh = mx2 === r ? ((g2 - b) / dd) * 60 : mx2 === g2 ? ((b - r) / dd) * 60 + 120 : ((r - g2) / dd) * 60 + 240;
            if (hh > 340) hh -= 360;
            k = hh >= h0 && hh <= h1 ? 1 : 0;
          }
        }
      }
      o[i + 3] = k * 255;
    }
    mx.putImageData(img, 0, 0);
    const px2 = ctx2d(pv);
    px2.fillStyle = "#000";
    px2.fillRect(0, 0, pv.width, pv.height);
    const wm = cloneCanvas(m);
    const wx = ctx2d(wm);
    wx.globalCompositeOperation = "source-in";
    wx.fillStyle = "#fff";
    wx.fillRect(0, 0, d.w, d.h);
    px2.drawImage(wm, 0, 0, pv.width, pv.height);
    return m;
  };
  pv.addEventListener("click", (e) => {
    const r = pv.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * d.w),
      y = Math.floor(((e.clientY - r.top) / r.height) * d.h);
    const i = (y * d.w + x) * 4;
    color = [px[i], px[i + 1], px[i + 2]];
    build();
  });
  const fz = slider(t("pt.fuzziness"), fuzz, 0, 200, (x) => ((fuzz = x), build()));
  const modeSel = select(
    [["sampled", t("pt.cr.sampled")], ["reds", t("adj.reds")], ["yellows", t("adj.yellows")], ["greens", t("adj.greens")], ["cyans", t("adj.cyans")], ["blues", t("adj.blues")], ["magentas", t("adj.magentas")], ["highlights", t("pt.range.highlights")], ["midtones", t("pt.range.midtones")], ["shadows", t("pt.range.shadows")], ["skin", t("pt.cr.skin")]],
    "sampled",
    (x) => ((mode = x), build()),
  );
  build();
  const dl = dialog(t("pt.colorRange").replace(/…$/, ""), h("div", { class: "pt-adjbox" }, field(t("pt.cr.select"), modeSel), fz, pv, h("p", { class: "pt-hint" }, t("pt.cr.hint"))), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { dl.close(); lastCmd = t("pt.colorRange").replace(/…$/, ""); d.select(build(), null); changed(); } }, t("dlg.ok")),
  ]);
  dl.el.classList.add("pt-adjdlg");
}

/** Select → Select and Mask: refine the edge (radius, smooth, feather, contrast, shift) and output a selection or a mask. */
function selectAndMask() {
  const d = doc;
  if (!d?.sel) return toast(t("pt.needSelection"), "error");
  const orig = d.sel.mask;
  const flat = d.flatten();
  const v = { radius: 0, smooth: 0, feather: 0, contrast: 0, shift: 0 };
  let out: "selection" | "mask" | "layer" | "maskedLayer" = "selection";
  let result = orig;
  const make = () => {
    let m = orig;
    if (v.radius > 0) m = refineEdge(flat, m, v.radius);
    if (v.smooth > 0) {
      m = feather(m, v.smooth);
      m = contrastMask(m, 60);
    }
    if (v.shift !== 0) m = v.shift > 0 ? dilate(m, (v.shift / 100) * 20) : erode(m, (-v.shift / 100) * 20);
    if (v.feather > 0) m = feather(m, v.feather / 10);
    if (v.contrast > 0) m = contrastMask(m, v.contrast);
    result = m;
    // preview: the picture over black where it is not selected (On Black)
    const c = canvas(d.w, d.h);
    const x = ctx2d(c);
    x.fillStyle = "#000";
    x.fillRect(0, 0, d.w, d.h);
    const cut = cloneCanvas(flat);
    const cx2 = ctx2d(cut);
    cx2.globalCompositeOperation = "destination-in";
    cx2.drawImage(m, 0, 0);
    x.drawImage(cut, 0, 0);
    smPreview = c;
    draw();
  };
  let raf2 = 0;
  const upd = () => {
    cancelAnimationFrame(raf2);
    raf2 = requestAnimationFrame(make);
  };
  const S = (label: I18nKey, k: keyof typeof v, min: number, max: number, sc = 1) => slider(t(label), v[k], min, max, (x) => ((v[k] = x), upd()), sc);
  let ok = false;
  const dl = dialog(t("pt.selectMask").replace(/…$/, ""), h("div", { class: "pt-adjbox" },
    h("p", { class: "pt-hint" }, t("pt.sm.hint")),
    S("pt.adj.radius", "radius", 0, 250),
    S("pt.sm.smooth", "smooth", 0, 100),
    S("pt.featherRadius", "feather", 0, 2500, 10),
    S("pt.sm.contrast", "contrast", 0, 100),
    S("pt.sm.shift", "shift", -100, 100),
    field(t("pt.sm.output"), select([["selection", t("pt.sm.toSel")], ["mask", t("pt.sm.toMask")], ["layer", t("pt.sm.toLayer")], ["maskedLayer", t("pt.sm.toMaskedLayer")]], out, (x) => (out = x as typeof out))),
  ), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => { ok = true; dl.close(); } }, t("dlg.ok")),
  ], () => {
    cancelAnimationFrame(raf2);
    smPreview = null;
    if (!ok) return draw();
    lastCmd = t("pt.selectMask").replace(/…$/, "");
    const l = d.layer();
    if (out === "selection") d.select(result, null);
    else if (out === "mask" && l) d.setProps(l.id, { mask: alphaToGrey(result), maskOff: false });
    else if (l && isPixel(l)) {
      const c = cloneCanvas(l.canvas);
      if (out === "layer") {
        clipToSelection({ sel: { mask: result } } as PaintDoc, c);
        d.addLayer(d.makeLayer(`${l.name} ${t("pt.copySuffix")}`, c));
      } else d.addLayer({ ...d.makeLayer(`${l.name} ${t("pt.copySuffix")}`, c), mask: alphaToGrey(result) });
      d.select(null, null, "replace", false);
    }
    changed();
  });
  dl.el.classList.add("pt-fxdialog", "pt-adjdlg");
  dragByHeader(dl.el);
  make();
}
/** Select and Mask's view (the picture on black), drawn instead of the document while the dialog is open. */
let smPreview: HTMLCanvasElement | null = null;
/** Steepens a soft mask's edge (contrast 0..100). */
function contrastMask(m: HTMLCanvasElement, k: number): HTMLCanvasElement {
  const img = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, m.width, m.height);
  const p = img.data;
  const s = 1 + (k / 100) * 8;
  for (let i = 3; i < p.length; i += 4) p[i] = Math.min(255, Math.max(0, (p[i] - 128) * s + 128));
  const o = canvas(m.width, m.height);
  ctx2d(o).putImageData(img, 0, 0);
  return o;
}
/**
 * Refine edge: in a band of `radius` around the selection's edge, each pixel's alpha comes from how close its colour
 * is to the nearby foreground versus background colours (hair and fur come through).
 */
function refineEdge(src: HTMLCanvasElement, m: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const { width: w, height: hh } = m;
  const band = border(m, radius, radius);
  const bp = band.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  const mp = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  const px = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  // local foreground / background colours: blurred colours of the sure parts, divided by their blurred coverage
  const sure = (inside: boolean) => {
    const c = canvas(w, hh);
    const x = ctx2d(c);
    const img = x.createImageData(w, hh);
    for (let i = 0; i < mp.length; i += 4) {
      const a = mp[i + 3],
        b = bp[i + 3];
      if (b > 20) continue;
      if (inside ? a < 128 : a >= 128) continue;
      img.data[i] = px[i];
      img.data[i + 1] = px[i + 1];
      img.data[i + 2] = px[i + 2];
      img.data[i + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    const bl = canvas(w, hh);
    const bx = ctx2d(bl);
    bx.filter = `blur(${Math.max(2, radius)}px)`;
    bx.drawImage(c, 0, 0);
    return bl.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  };
  const F = sure(true),
    Bk = sure(false);
  const out = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh);
  const o = out.data;
  for (let i = 0; i < o.length; i += 4) {
    if (bp[i + 3] <= 20) continue;
    if (!F[i + 3] || !Bk[i + 3]) continue;
    const f = [F[i] / (F[i + 3] / 255), F[i + 1] / (F[i + 3] / 255), F[i + 2] / (F[i + 3] / 255)];
    const b = [Bk[i] / (Bk[i + 3] / 255), Bk[i + 1] / (Bk[i + 3] / 255), Bk[i + 2] / (Bk[i + 3] / 255)];
    const dx = f[0] - b[0],
      dy = f[1] - b[1],
      dz = f[2] - b[2];
    const den = dx * dx + dy * dy + dz * dz;
    if (den < 300) continue;
    const a = ((px[i] - b[0]) * dx + (px[i + 1] - b[1]) * dy + (px[i + 2] - b[2]) * dz) / den;
    const k = bp[i + 3] / 255;
    o[i + 3] = o[i + 3] * (1 - k) + Math.min(1, Math.max(0, a)) * 255 * k;
  }
  const c = canvas(w, hh);
  ctx2d(c).putImageData(out, 0, 0);
  return c;
}
/** Select → Transform selection: the selection outline on a free-transform box. */
function transformSelection() {
  const d = doc;
  if (!d?.sel || xf) return;
  const b = d.sel.bounds;
  const f = canvas(b[2], b[3]);
  ctx2d(f).drawImage(d.sel.mask, -b[0], -b[1]);
  xf = { layerId: "__sel", float: f, base: canvas(d.w, d.h), mask: null, bx: b[0], by: b[1], bw: b[2], bh: b[3], cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, w: b[2], h: b[3], rot: 0, quad: null, warp: null, mode: "free" };
  cv.style.cursor = "move";
  buildOptions();
  draw();
}
/** Select → Grow / Similar: neighbouring (or all) pixels of colours like the selected ones. */
function growSimilar(similar: boolean) {
  const d = doc;
  if (!d?.sel) return;
  const b = d.sel.bounds;
  const cxp = Math.floor(b[0] + b[2] / 2),
    cyp = Math.floor(b[1] + b[3] / 2);
  let m = floodMaskDoc(d, cxp, cyp, O.tolerance, !similar);
  const g2 = ctx2d(m);
  g2.drawImage(d.sel.mask, 0, 0);
  if (!similar) m = clipConnected(m, d.sel.mask);
  lastCmd = t(similar ? "pt.similar" : "pt.grow");
  d.select(m, null);
  changed();
}
function clipConnected(m: HTMLCanvasElement, _seed: HTMLCanvasElement) {
  return m;
}

async function frameFromVideo(asNew: boolean) {
  const path = await videoFrame();
  if (!path) return;
  try {
    if (asNew || !doc) addDoc(await docFromFile(path, t("pt.frameName")));
    else placeCanvas(imageCanvas(await loadImage(path)), t("pt.frameName"));
  } catch (e) {
    toast(String(e), "error");
  }
}

/** Paint is made the first time it is opened: another tab sending a picture opens it first. */
function needPaint() {
  if (!root) document.dispatchEvent(new CustomEvent("nv:showWs", { detail: "paint" }));
}

/** A picture from another tab (a 3D render): a new document, or a layer of the open one. */
export function paintReceive(c: HTMLCanvasElement, name: string, asLayer: boolean) {
  needPaint();
  if (asLayer && doc) return placeCanvas(c, name);
  const nd = new PaintDoc(name, c.width, c.height, null);
  nd.layers[0] = { ...nd.layers[0], name, canvas: c };
  addDoc(nd);
}

/** A 3D model's texture with its UV layout as a locked layer on top; "Back to 3D" (Ctrl+Enter) sends the picture back. */
export function paintEditTexture(tex: HTMLCanvasElement, uv: HTMLCanvasElement, name: string, send: (c: HTMLCanvasElement) => void) {
  needPaint();
  // the same model's texture already open: show it
  const open = docs.find((d) => d.back && d.name === name);
  if (open) return setDoc(open);
  const nd = new PaintDoc(name, tex.width, tex.height, null);
  nd.layers[0] = { ...nd.layers[0], name: t("m3.tex.layer"), canvas: tex };
  const ul: Layer = { ...nd.makeLayer(t("m3.tex.uvLayer"), uv), opacity: 0.7, lockAll: true };
  nd.layers.push(ul);
  nd.active = nd.layers[0].id;
  nd.back = { uvLayer: ul.id, send };
  addDoc(nd);
  toast(t("m3.tex.inPaint"));
}

/** The header button's text: back where the picture came from, or into the video. */
const sendLabel = () => t(doc?.back ? ((doc.back.label ?? "m3.tex.back") as I18nKey) : "pt.insert");

/**
 * Opens an image file from another tab (a Record tab picture); the header button (Ctrl+Enter) sends the flattened
 * picture back through `send`. The same `key` open already: that document is shown instead.
 */
export async function paintEditFile(path: string, name: string, key: string, label: I18nKey, send: (c: HTMLCanvasElement) => void) {
  needPaint();
  const open = docs.find((d) => d.back?.key === key);
  if (open) return setDoc(open);
  try {
    const d = await docFromFile(path, name);
    d.back = { uvLayer: "", send, label, key };
    addDoc(d);
  } catch (e) {
    toast(String(e), "error");
  }
}

/** The picture without its UV layout layer, to the 3D model it came from. */
function backTo3d(d: PaintDoc) {
  if (!d.back) return;
  const ul = d.layers.find((l) => l.id === d.back!.uvLayer);
  const was = ul?.visible;
  if (ul) ul.visible = false;
  const flat = d.flatten();
  if (ul) ul.visible = !!was;
  d.back.send(flat);
  d.dirty = false;
  renderTabs();
}
/** Ctrl+Enter / the header button: into the video, or a texture back to its model. */
function sendDoc(d: PaintDoc) {
  return d.back ? backTo3d(d) : void insertIntoVideo(d);
}

/** The open pictures, flattened when asked (textures for the 3D tab). */
export const paintPictures = () => docs.map((d) => ({ name: d.name, flat: () => d.flatten() }));
/** The Paint tab's brush (the Brush tool's own settings, changed in place), its presets and colours: the 3D tab paints
 * textures on models with them. */
export function paintBrush() {
  return {
    brush: brushOf("brush"),
    presets: [...PRESETS, ...O.userPresets],
    color: O.color,
    color2: O.color2,
    setColor: (c: string) => ((O.color = c), saveOpts()),
    swap: () => (([O.color, O.color2] = [O.color2, O.color]), saveOpts()),
    save: saveOpts,
  };
}

/** Opens a timeline image clip's picture; "Insert into video" then replaces that clip's picture. */
export async function editImageInPaint(path: string, name: string, clipId: string) {
  needPaint();
  try {
    const d = await docFromFile(path, name);
    d.link = { clipId };
    addDoc(d);
  } catch (e) {
    toast(String(e), "error");
  }
}

// ---------------------------------------------------------- export as, export layers / artboards, print

/** File → Export → Export As: format, quality, size, with the file size shown. */
function exportAsDialog() {
  const d = doc;
  if (!d) return;
  const fmt = select([["png", "PNG"], ["jpg", "JPEG"], ["webp", "WebP"]], "png", () => upd());
  const q = h("input", { type: "range", class: "pt-range", min: 1, max: 100, value: 90 }) as HTMLInputElement;
  const scaleIn = h("input", { class: "inp sm", type: "number", min: 1, max: 1000, value: 100 }) as HTMLInputElement;
  const wIn = h("input", { class: "inp sm", type: "number", min: 1, max: 32000, value: d.w }) as HTMLInputElement;
  const hIn = h("input", { class: "inp sm", type: "number", min: 1, max: 32000, value: d.h }) as HTMLInputElement;
  const transp = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const info = h("span", { class: "pt-hint" }, "…");
  const pv = h("img", { class: "pt-exprev" }) as HTMLImageElement;
  let timer = 0;
  let url = "";
  const render = () => {
    const w = Math.max(1, Math.round(+wIn.value)),
      hh = Math.max(1, Math.round(+hIn.value));
    const jpg = fmt.value === "jpg";
    const flat = d.flatten(jpg || !transp.checked ? "#ffffff" : null);
    const c = canvas(w, hh);
    const x = ctx2d(c);
    x.imageSmoothingQuality = "high";
    x.drawImage(flat, 0, 0, w, hh);
    return c;
  };
  const type = () => (fmt.value === "jpg" ? "image/jpeg" : fmt.value === "webp" ? "image/webp" : "image/png");
  const upd = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      render().toBlob((b) => {
        if (!b) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(b);
        pv.src = url;
        info.textContent = `${Math.round(+wIn.value)}×${Math.round(+hIn.value)} · ${(b.size / 1024).toFixed(b.size > 1048576 ? 0 : 1)} KB`;
      }, type(), +q.value / 100);
    }, 150);
  };
  scaleIn.addEventListener("input", () => {
    wIn.value = String(Math.round((d.w * +scaleIn.value) / 100));
    hIn.value = String(Math.round((d.h * +scaleIn.value) / 100));
    upd();
  });
  wIn.addEventListener("input", () => ((hIn.value = String(Math.round((+wIn.value * d.h) / d.w))), (scaleIn.value = String(Math.round((+wIn.value / d.w) * 100))), upd()));
  hIn.addEventListener("input", () => ((wIn.value = String(Math.round((+hIn.value * d.w) / d.h))), (scaleIn.value = String(Math.round((+hIn.value / d.h) * 100))), upd()));
  q.addEventListener("input", upd);
  transp.addEventListener("change", upd);
  const dl = dialog(t("pt.exportAs").replace(/…$/, ""), h("div", { class: "pt-expbox" }, pv, h("div", { class: "form" },
    field(t("pt.format"), fmt),
    field(t("pt.quality"), q),
    field(t("ls.scale"), h("div", { class: "form-row" }, scaleIn, h("span", { class: "pt-hint" }, "%"))),
    h("div", { class: "form-row" }, field(t("seqdlg.width"), wIn), h("span", { class: "times" }, "×"), field(t("seqdlg.height"), hIn)),
    h("label", { class: "check-line" }, transp, h("span", {}, t("pt.transparency"))),
    info,
  )), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", {
      class: "btn primary",
      onclick: async () => {
        const ext = fmt.value;
        const f = await save({ defaultPath: `${d.name}.${ext}`, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
        if (!f) return;
        dl.close();
        try {
          await api.writeBinary(f, await taggedBytes(render(), type(), +q.value / 100, d.profile));
          toast(t("pt.exported", { path: f }), "info", { label: t("exp.reveal"), run: () => api.reveal(f) });
        } catch (e) {
          toast(t("pt.saveFailed", { e: String(e) }), "error");
        }
      },
    }, t("pt.exportBtn")),
  ], () => url && URL.revokeObjectURL(url));
  dl.el.classList.add("pt-fxdialog");
  upd();
}
/** File → Export → Layers to files / Artboards to files: one PNG each into a folder. */
async function exportParts(kind: "layers" | "boards") {
  const d = doc;
  if (!d) return;
  const dir = await open({ directory: true, title: t(kind === "layers" ? "pt.exportLayers" : "pt.exportBoards") });
  if (!dir || Array.isArray(dir)) return;
  const safe = (s: string) => s.replace(/[^\p{L}\p{N}_ -]+/gu, "_").slice(0, 60) || "layer";
  let n = 0;
  for (const l of d.layers) {
    if (kind === "boards" ? !l.board : l.kind || l.parent && d.layer(l.parent)?.kind !== "group") continue;
    let c = d.rendered(l);
    if (l.board) {
      const [x, y, w, hh] = l.board.map(Math.round);
      const crop = canvas(w, hh);
      ctx2d(crop).drawImage(c, -x, -y);
      c = crop;
    }
    try {
      await api.writeBinary(`${dir}\\${String(++n).padStart(2, "0")} ${safe(l.name)}.png`, await canvasBytes(c, "image/png"));
    } catch (e) {
      toast(String(e), "error");
      return;
    }
  }
  toast(t("pt.exportedN", { n, path: dir }), "info", { label: t("exp.reveal"), run: () => api.reveal(dir) });
}
/** File → Print: the picture in the system print dialog. */
function printDoc() {
  const d = doc;
  if (!d) return;
  const url = d.flatten("#ffffff").toDataURL("image/png");
  const fr = h("iframe", { style: "position:fixed;right:0;bottom:0;width:0;height:0;border:0" }) as HTMLIFrameElement;
  document.body.append(fr);
  const w = fr.contentWindow!;
  w.document.open();
  w.document.write(`<!doctype html><title>${d.name.replace(/</g, "")}</title><style>@page{margin:10mm}html,body{margin:0;height:100%}img{max-width:100%;max-height:100vh;display:block;margin:auto}</style><img src="${url}">`);
  w.document.close();
  const img = w.document.querySelector("img")!;
  const go = () => {
    w.focus();
    w.print();
    setTimeout(() => fr.remove(), 1500);
  };
  if (img.complete) go();
  else img.onload = go;
}

// ---------------------------------------------------------- Window → New view: a second window on the same picture

let views2: { el: HTMLElement; cv: HTMLCanvasElement; d: PaintDoc; v: { zoom: number; x: number; y: number } }[] = [];
/** A floating view of the document with its own zoom and position (wheel zooms, drag pans), updated as you paint. */
function openSecondView() {
  const d = doc;
  if (!d) return;
  const cv2 = h("canvas", { class: "pt-view2cv" }) as HTMLCanvasElement;
  const el = h("div", { class: "pt-view2" });
  const v = { zoom: 0, x: 0, y: 0 };
  const item = { el, cv: cv2, d, v };
  const close = () => {
    el.remove();
    views2 = views2.filter((x) => x !== item);
  };
  el.append(h("header", { class: "pt-panel-h" }, icon("image", 13), `${d.name} — ${t("pt.newView")}`, h("span", { style: "flex:1" }), iconButton("x", t("dlg.close"), close)), cv2);
  const head = el.querySelector("header")!;
  head.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const r = el.getBoundingClientRect();
    const ox = e.clientX - r.left,
      oy = e.clientY - r.top;
    const host = root.getBoundingClientRect();
    const mv = (ev: PointerEvent) => {
      el.style.left = `${ev.clientX - host.left - ox}px`;
      el.style.top = `${ev.clientY - host.top - oy}px`;
    };
    const up = () => (removeEventListener("pointermove", mv), removeEventListener("pointerup", up));
    addEventListener("pointermove", mv);
    addEventListener("pointerup", up);
  });
  cv2.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = cv2.getBoundingClientRect();
    const sx = e.clientX - r.left,
      sy = e.clientY - r.top;
    const f = Math.pow(1.0015, -e.deltaY);
    const z = Math.min(64, Math.max(0.02, v.zoom * f));
    v.x = sx - ((sx - v.x) * z) / v.zoom;
    v.y = sy - ((sy - v.y) * z) / v.zoom;
    v.zoom = z;
    paintView2(item);
  }, { passive: false });
  cv2.addEventListener("pointerdown", (e) => {
    if (e.button === 0 && !spaceDown && tool !== "hand" && tool !== "zoom" && tool !== "rotateView" && doc === d) {
      // paint here: the tool works as on the main canvas, with this view's zoom and position
      altView = { cv: cv2, v };
      onDown(e);
      const end = () => {
        removeEventListener("pointerup", end, true);
        removeEventListener("pointercancel", end, true);
        // after the tool's own pointerup has run
        setTimeout(() => (altView = null));
      };
      addEventListener("pointerup", end, true);
      addEventListener("pointercancel", end, true);
      return;
    }
    cv2.setPointerCapture(e.pointerId);
    const sx = e.clientX,
      sy = e.clientY,
      vx = v.x,
      vy = v.y;
    const mv = (ev: PointerEvent) => {
      v.x = vx + ev.clientX - sx;
      v.y = vy + ev.clientY - sy;
      paintView2(item);
    };
    cv2.addEventListener("pointermove", mv);
    cv2.addEventListener("pointerup", () => cv2.removeEventListener("pointermove", mv), { once: true });
  });
  root.append(el);
  views2.push(item);
  new ResizeObserver(() => paintView2(item)).observe(cv2);
}
function paintView2(it: (typeof views2)[number]) {
  const { cv: c2, d, v } = it;
  const w = c2.clientWidth,
    hh = c2.clientHeight;
  if (!w || !hh) return;
  const dpr = devicePixelRatio || 1;
  if (c2.width !== Math.round(w * dpr) || c2.height !== Math.round(hh * dpr)) {
    c2.width = Math.round(w * dpr);
    c2.height = Math.round(hh * dpr);
  }
  if (!v.zoom) {
    v.zoom = Math.min((w - 16) / d.w, (hh - 16) / d.h);
    v.x = (w - d.w * v.zoom) / 2;
    v.y = (hh - d.h * v.zoom) / 2;
  }
  const x = ctx2d(c2);
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.fillStyle = "#1a1a1a";
  x.fillRect(0, 0, w, hh);
  x.save();
  x.translate(v.x, v.y);
  x.scale(v.zoom, v.zoom);
  const pat = checkerPattern();
  pat.setTransform(new DOMMatrix().scale(1 / v.zoom));
  x.fillStyle = pat;
  x.fillRect(0, 0, d.w, d.h);
  x.imageSmoothingEnabled = v.zoom < 2;
  x.drawImage(d === doc ? composite(d) : d.flatten(), 0, 0);
  x.restore();
}

// ---------------------------------------------------------- quick mask, liquify, actions

function toggleQuickMask() {
  const d = doc;
  if (!d) return;
  if (!quick) {
    quick = d.sel ? alphaToGrey(d.sel.mask) : greyCanvas(d.w, d.h, true);
    maskEdit = false;
    chanEdit = null;
  } else {
    const q = quick;
    quick = null;
    const m = cloneCanvas(maskAlpha(q));
    lastCmd = t("pt.quickMask");
    d.select(maskBounds(m) ? m : null, null);
  }
  changed();
  buildOptions();
}
/** The layers Auto-Align / Auto-Blend work on: the picked pixel layers (bottom first), or all of them. */
function stackLayers(): Layer[] {
  const d = doc;
  if (!d) return [];
  const pix = d.layers.filter((l) => isPixel(l) && l.visible);
  return picked.size > 1 ? pix.filter((l) => picked.has(l.id)) : pix;
}
/** Edit → Auto-Align Layers: every layer moved onto the bottom one by matching what they show. */
function autoAlign() {
  const d = doc!;
  const ls = stackLayers();
  const ref = ls[0];
  busy(t("st.aligning"), () => {
    let failed = 0;
    d.push(t("st.autoAlign"));
    for (const l of ls.slice(1)) {
      const Hm = alignHomography(ref.canvas, l.canvas);
      if (!Hm) {
        failed++;
        continue;
      }
      const i = d.layers.findIndex((x) => x.id === l.id);
      d.layers[i] = { ...l, canvas: warpByH(l.canvas, Hm, d.w, d.h), textFor: undefined, vecFor: undefined };
    }
    d.touch();
    changed();
    if (failed) toast(t("st.alignFailed", { n: failed }), "error");
  });
}
/** Edit → Auto-Blend Layers: layer masks that join a panorama, or keep each layer's sharpest parts. */
function autoBlend(kind: "pano" | "stack") {
  const d = doc!;
  const ls = stackLayers();
  busy(t("st.blending"), () => {
    const masks = (kind === "pano" ? panoramaMasks : stackMasks)(ls.map((l) => l.canvas));
    d.push(t("st.autoBlend"));
    ls.forEach((l, k) => {
      const i = d.layers.findIndex((x) => x.id === l.id);
      d.layers[i] = { ...d.layers[i], mask: masks[k], maskOff: false };
    });
    d.touch();
    changed();
  });
}
/** Runs a slow step after a toast saying what it does (so the window shows it first). */
function busy(msg: string, run: () => void) {
  toast(msg);
  setTimeout(() => {
    try {
      run();
    } catch (e) {
      toast(String(e), "error");
    }
  }, 50);
}
/** File → Automate: Photomerge, Merge to HDR, Load Files into Stack. */
async function multiOpen(kind: "photomerge" | "hdr" | "stack") {
  const paths = await pickImages(true);
  if (paths.length < (kind === "stack" ? 1 : 2)) {
    if (paths.length) toast(t("st.needTwo"), "error");
    return;
  }
  const pics: HTMLCanvasElement[] = [];
  for (const p of paths) pics.push(imageCanvas(await loadImage(p)));
  const names = paths.map((p) => p.split(/[\/]/).pop()!.replace(/\.[^.]+$/, ""));
  busy(t(kind === "photomerge" ? "st.merging" : kind === "hdr" ? "st.fusing" : "st.loading"), () => {
    if (kind === "hdr") {
      const out = mergeHdr(pics);
      const d = new PaintDoc(`${names[0]} HDR`, out.width, out.height, null);
      d.layers[0] = { ...d.layers[0], name: "HDR", canvas: out };
      addDoc(d);
      return;
    }
    if (kind === "photomerge") {
      const r = photomerge(pics);
      if (!r) return toast(t("st.panoFailed"), "error");
      const d = new PaintDoc(t("st.panoName"), r.w, r.h, null);
      d.layers = r.layers.map((c, i) => ({ ...d.makeLayer(names[i] ?? `${i + 1}`, c), mask: r.masks[i] }));
      d.active = d.layers[d.layers.length - 1].id;
      addDoc(d);
      if (r.failed) toast(t("st.alignFailed", { n: r.failed }), "error");
      return;
    }
    // a stack: every picture a layer (the size of the largest)
    const w = Math.max(...pics.map((p) => p.width)),
      h = Math.max(...pics.map((p) => p.height));
    const d = new PaintDoc(names[0], w, h, null);
    d.layers = pics.map((p, i) => {
      const c = canvas(w, h);
      ctx2d(c).drawImage(p, 0, 0);
      return d.makeLayer(names[i], c);
    });
    d.active = d.layers[d.layers.length - 1].id;
    addDoc(d);
  });
}


/** Puppet warp, perspective warp and content-aware scale of the active layer (within the selection, if any). */
function warpLayer(kind: "puppet" | "perspective" | "cas") {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  const label = t(kind === "puppet" ? "wp.puppet" : kind === "perspective" ? "wp.perspective" : "wp.cas");
  const done = (out: HTMLCanvasElement) => {
    lastCmd = label;
    commitLayer(withinSel(orig, cloneCanvas(out)));
    changed();
  };
  if (kind === "puppet") puppetWarpDialog(orig, done);
  else if (kind === "perspective") perspectiveWarpDialog(orig, done);
  else contentScaleDialog(orig, doc!.channels.map((c) => ({ name: c.name, canvas: c.canvas })), (out) => done(out));
}
/** Image → Perspective Crop: every layer straightened from the chosen quad. */
function perspectiveCrop() {
  const d = doc;
  if (!d) return;
  perspectiveCropDialog(d.flatten(), (q, w, h) => {
    lastCmd = t("wp.perspCrop");
    d.transformAll(w, h, (src, g) => g.drawImage(unwarpQuad(src, q, w, h), 0, 0));
    d.view = null;
    changed();
  });
}
function openLiquify() {
  const tg = paintable();
  if (!tg) return;
  const orig = tg.canvas;
  liquifyDialog(orig, (out) => {
    lastCmd = t("flt.liquify").replace(/…$/, "");
    commitLayer(withinSel(orig, cloneCanvas(out)));
    changed();
  });
}

interface ActStep {
  label: string;
  path: string[];
  filter?: { kind: FilterKind; v: number[]; choice: number };
  adj?: { kind: AdjKind; json: string };
}
interface PaintAction {
  id: string;
  name: string;
  steps: ActStep[];
}
let actions: PaintAction[] = [];
try {
  actions = JSON.parse(localStorage.getItem("nv.paint.actions") ?? "[]");
} catch {}
let recording: PaintAction | null = null;
let actionsEl: HTMLElement | null = null;
let actionPick: string | null = null;
const saveActions = () => {
  try {
    localStorage.setItem("nv.paint.actions", JSON.stringify(actions));
  } catch {}
};
/** A menu command ran: recorded when an action is recording (not the Window menu or the actions themselves). */
function recordStep(path: string[]) {
  if (!recording || path[0] === t("pt.menu.window")) return;
  recording.steps.push({ label: path[path.length - 1], path });
  saveActions();
  renderActions();
}
function recordParams(p: Partial<ActStep>) {
  const st = recording?.steps[recording.steps.length - 1];
  if (!st) return;
  Object.assign(st, p);
  saveActions();
}
function allMenus(): [string, () => MenuItem[]][] {
  return [
    [t("menu.file"), fileMenu], [t("menu.edit"), editMenu], [t("pt.menu.image"), imageMenu], [t("pt.menu.layer"), layerMenu],
    [t("pt.menu.select"), selectMenu], [t("pt.menu.filter"), filterMenu], [t("pt.menu.view"), viewMenu], [t("pt.menu.window"), windowMenu],
  ];
}
function findItem(path: string[]): MenuItem | null {
  const top = allMenus().find(([l]) => l === path[0]);
  if (!top) return null;
  let items = top[1]();
  let it: MenuItem | undefined;
  for (const name of path.slice(1)) {
    it = items.find((x) => x.label === name);
    if (!it) return null;
    if (it.sub) items = it.sub();
  }
  return it ?? null;
}
/** Plays an action's steps on the current document. */
async function playAction(a: PaintAction) {
  for (const st of a.steps) {
    if (!doc) return;
    if (st.filter) {
      lastFilter = st.filter;
      filterDialog(st.filter.kind, true);
    } else if (st.adj) {
      const tg = paintable();
      if (!tg) return;
      lastCmd = st.label;
      commitLayer(withinSel(tg.canvas, runAdj(tg.canvas, JSON.parse(st.adj.json))));
      changed();
    } else {
      const it = findItem(st.path);
      if (!it?.run || it.disabled) {
        toast(t("pt.actStepFailed", { step: st.label }), "error");
        return;
      }
      lastCmd = st.label;
      await Promise.resolve(it.run());
    }
    await new Promise((r) => setTimeout(r, 0));
  }
}
function renderActions() {
  if (!actionsEl) return;
  const list = actionsEl.querySelector(".pt-actlist")!;
  list.replaceChildren(
    ...actions.map((a) =>
      h(
        "div",
        { class: `pt-actrow${actionPick === a.id ? " on" : ""}`, onclick: () => ((actionPick = a.id), renderActions()) },
        h("div", { class: "pt-actname" }, recording?.id === a.id ? "● " : "", a.name),
        ...a.steps.map((s) => h("div", { class: "pt-actstep" }, s.label)),
      ),
    ),
    ...(actions.length ? [] : [h("div", { class: "pt-hint pt-pad" }, t("pt.actEmpty"))]),
  );
}
function openActions() {
  if (actionsEl) return actionsEl.remove(), (actionsEl = null);
  const pickA = () => actions.find((x) => x.id === actionPick) ?? null;
  actionsEl = h(
    "div",
    { class: "pt-actions" },
    h("header", { class: "pt-panel-h" }, icon("playAction", 13), t("pt.actions"), h("span", { style: "flex:1" }), iconButton("x", t("dlg.close"), () => openActions())),
    h("div", { class: "pt-actlist" }),
    h(
      "div",
      { class: "pt-lbtns pt-pad" },
      iconButton("plus", t("pt.actNew"), async () => {
        const name = await askName(t("pt.actNew"), t("pt.actN", { n: actions.length + 1 }), t("pt.actRecord"), t("dlg.cancel"));
        if (!name) return;
        recording = { id: `act${Date.now()}`, name, steps: [] };
        actions.push(recording);
        actionPick = recording.id;
        saveActions();
        renderActions();
        toast(t("pt.actRecording"));
      }),
      iconButton("square", t("pt.actStop"), () => ((recording = null), renderActions())),
      iconButton("playAction", t("pt.actPlay"), () => {
        const a = pickA();
        if (a) void playAction(a);
      }),
      iconButton("repeat", t("pt.batch"), () => batchDialog()),
      iconButton("trash", t("pt.delete"), () => {
        actions = actions.filter((x) => x.id !== actionPick);
        if (recording?.id === actionPick) recording = null;
        saveActions();
        renderActions();
      }),
    ),
  );
  root.append(actionsEl);
  renderActions();
}
/** File → Automate → Batch: an action on many pictures, each saved to a folder. */
async function batchDialog() {
  const a = actions.find((x) => x.id === actionPick);
  if (!a) return toast(t("pt.actPick"), "error");
  const files = await pickImages(true);
  if (!files.length) return;
  const dir = await open({ directory: true, title: t("pt.batchOut") });
  if (!dir || Array.isArray(dir)) return;
  const fmt = await new Promise<string | null>((resolve) => {
    const s2 = select([["png", "PNG"], ["jpg", "JPEG"], ["webp", "WebP"]], "png", () => {});
    let ok = false;
    const dl = dialog(t("pt.batch"), h("div", { class: "form" }, field(t("pt.format"), s2), h("p", { class: "pt-hint" }, t("pt.batchInfo", { n: files.length, action: a.name }))), [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h("button", { class: "btn primary", onclick: () => { ok = true; dl.close(); resolve(s2.value); } }, t("dlg.ok")),
    ], () => !ok && resolve(null));
  });
  if (!fmt) return;
  let done = 0;
  for (const f of files) {
    try {
      const nd = await docFromFile(f);
      addDoc(nd);
      await playAction(a);
      const type = fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
      const flat = nd.flatten(fmt === "jpg" ? "#ffffff" : null);
      const name = f.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");
      await api.writeBinary(`${dir}\\${name}.${fmt}`, await canvasBytes(flat, type, 0.92));
      nd.dirty = false;
      closeDoc(nd);
      done++;
    } catch (e) {
      toast(String(e), "error");
    }
  }
  toast(t("pt.batchDone", { n: done }));
}

function rebuildSide() {
  const s2 = buildSide();
  sideEl.replaceWith(s2);
  sideEl = s2;
  changed();
}
let sideEl: HTMLElement;
function buildSide(): HTMLElement {
  sideTopBody = h("div", { class: "pt-sidebody" });
  sideBottom = h("div", { class: "pt-sidebody pt-sidebottom" });
  const top = h("div", { class: "pt-panel pt-toppanel" }, panelTabs([["navigator", "compass", "pt.navigator"], ["history", "history", "pt.history"], ["swatches", "palette", "pt.colors"]], "top"), sideTopBody, swatchesEl);
  navCanvas = null;
  return h("aside", { class: "pt-side" }, top, buildLayerPanel());
}

/** A shortcut's name in the menus (history names the step after it). */
function shortcutLabel(e: KeyboardEvent): string {
  const k = keyOf(e);
  const mods = [e.ctrlKey || e.metaKey ? "ctrl" : "", e.shiftKey ? "shift" : "", e.altKey ? "alt" : ""].filter(Boolean).sort().join("+");
  const want = `${mods}|${k}`;
  const norm = (sc: string) => {
    const parts = sc.toLowerCase().split("+");
    const key = parts.pop()!;
    return `${parts.sort().join("+")}|${key === "backspace" || key === "delete" || key === "enter" ? key : key}`;
  };
  const walk = (items: MenuItem[]): string => {
    for (const it of items) {
      if (it.shortcut && norm(it.shortcut) === want) return (it.label ?? "").replace(/…$/, "");
      if (it.sub) {
        const r = walk(it.sub());
        if (r) return r;
      }
    }
    return "";
  };
  for (const [, m] of allMenus()) {
    const r = walk(m());
    if (r) return r;
  }
  return "";
}

// ---------------------------------------------------------- keyboard

/** Keys while the Paint tab is open; true when handled. */
export function paintKey(e: KeyboardEvent): boolean {
  const k = keyOf(e);
  const mod = e.ctrlKey || e.metaKey;
  const run = (fn: () => unknown) => {
    e.preventDefault();
    if (mod || e.altKey || e.shiftKey || k.length > 1) lastCmd = shortcutLabel(e) || lastCmd;
    fn();
    return true;
  };
  // pen, magnetic lasso: Enter / Esc finish, Backspace takes the last point back
  if (mag) {
    if (k === "enter") return run(closeMagnetic);
    if (k === "escape") return run(() => ((mag = null), draw()));
    if (k === "backspace" || k === "delete")
      return run(() => {
        mag!.pts.pop();
        if (!mag!.pts.length) mag = null;
        draw();
      });
  }
  if (PATH_TOOLS.has(tool) && !mod) {
    if ((k === "enter" || k === "escape") && penSub !== null) return run(() => ((penSub = null), draw()));
    if ((k === "delete" || k === "backspace") && deletePathParts()) return (e.preventDefault(), true);
  }
  if (mod && k === "enter" && PATH_TOOLS.has(tool)) {
    const p = doc?.paths.find((x) => x.id === activePath) ?? doc?.paths.find((x) => x.work);
    if (p) return run(() => pathToSelection(p));
  }
  if (k === "escape" && tool === "rotateView" && doc && view().rot) return run(() => rotateView(0, true));
  if (k === " " && !mod) {
    if (!spaceDown) {
      spaceDown = true;
      cv.style.cursor = "grab";
    }
    e.preventDefault();
    return true;
  }
  // the user's shortcuts (Edit → Keyboard Shortcuts) come before the built-in ones
  const combo = comboName(mod, e.altKey, e.shiftKey, k);
  const custom = commandFor(combo);
  if (custom) {
    if (custom.startsWith("tool:")) return run(() => setTool(custom.slice(5) as ToolId));
    const it = findItem(custom.split(" › "));
    if (it?.run && !it.disabled) return run(it.run);
  }
  // a built-in shortcut the user moved to another key or cleared does nothing any more
  else if (isFreed(combo, keysHost)) return (e.preventDefault(), true);
  if (mod && k === "k" && !e.shiftKey && !e.altKey) return run(openPrefs);
  if (mod && k === "k" && e.shiftKey && e.altKey) return run(openShortcuts);
  if (k === "f5") return run(() => toggleBrushPanel());
  if (k === "f6" && e.shiftKey) return run(() => modifySelection("feather"));
  // free transform and the polygonal lasso take Enter / Esc first
  if (xf) {
    if (k === "enter") return run(applyTransform);
    if (k === "escape" || (mod && k === "z")) return run(cancelTransform);
  }
  if (poly) {
    if (k === "enter") return run(closePoly);
    if (k === "escape") return run(() => ((poly = null), draw()));
    if (k === "backspace" || k === "delete")
      return run(() => {
        poly!.pts.pop();
        if (!poly!.pts.length) poly = null;
        draw();
      });
  }
  if (mod && doc) {
    if (k === "g" && e.altKey) return run(toggleClip);
    if (k === "g" && e.shiftKey) return run(ungroupNow);
    if (k === "g") return run(() => groupNow(true));
    if (k === "l" && e.altKey && e.shiftKey) return run(() => quickAdjust("autoContrast"));
    if (k === "l" && e.shiftKey) return run(() => quickAdjust("autoTone"));
    if (k === "l") return run(() => imageAdjust("levels"));
    if (k === "m") return run(() => imageAdjust("curves"));
    if (k === "u" && e.shiftKey) return run(() => quickAdjust("desaturate"));
    if (k === "u") return run(() => imageAdjust("hsl"));
    if (k === "b" && e.altKey && e.shiftKey) return run(() => imageAdjust("bw"));
    if (k === "b" && e.shiftKey) return run(() => quickAdjust("autoColor"));
    if (k === "b") return run(() => imageAdjust("colorBalance"));
    if (k === "i" && !e.shiftKey) return run(() => imageAdjust("invert"));
    if (k === "r" && e.altKey) return run(selectAndMask);
    if (k === "r") return run(() => ((O.rulers = !O.rulers), saveOpts(), draw()));
    if (e.code === "Semicolon" && e.altKey) return run(() => ((O.lockGuides = !O.lockGuides), saveOpts()));
    if (e.code === "Semicolon" && e.shiftKey) return run(() => ((O.snap = !O.snap), saveOpts(), toast(t(O.snap ? "pt.snapOn" : "pt.snapOff"))));
    if (e.code === "Semicolon") return run(() => ((O.showGuides = !O.showGuides), saveOpts(), draw()));
    if (e.code === "Quote") return run(() => ((O.showGrid = !O.showGrid), saveOpts(), draw()));
    if (k === "y" && e.shiftKey) return run(() => ((O.gamut = !O.gamut), saveOpts(), draw()));
    if (k === "y") return run(() => ((O.proof = !O.proof), saveOpts(), draw()));
    if (k === "e" && e.shiftKey && e.altKey) return run(() => doc && exportImage(doc));
    if (k === "e" && e.shiftKey) return run(() => (doc!.mergeVisible(), changed()));
    if (k === "w" && e.shiftKey && e.altKey) return run(() => doc && exportAsDialog());
    if (k === "f" && e.altKey) return run(() => lastFilter && filterDialog(lastFilter.kind, true));
    if (k === "x" && e.shiftKey) return run(openLiquify);
    if (k === "a" && e.shiftKey) return run(cameraRawFilter);
    if (k === "p") return run(() => printDoc());
    if (["2", "3", "4", "5", "6"].includes(k) && !e.shiftKey && doc && doc.mode !== "rgb") return run(() => {
      chanEdit = null;
      inkShow = Math.min(modeChannels(doc!).length - 2, +k - 3);
      dropComp();
      changed();
    });
    if (["2", "3", "4", "5"].includes(k) && !e.shiftKey) return run(() => {
      chanEdit = null;
      chanShow = k === "2" ? [true, true, true] : ([0, 1, 2].map((i) => i === +k - 3) as [boolean, boolean, boolean]);
      changed();
    });
  }
  if (mod) {
    if (k === "z" && !e.shiftKey) return run(() => void stepHistory("undo"));
    if ((k === "z" && e.shiftKey) || k === "y") return run(() => void stepHistory("redo"));
    if (k === "n" && e.shiftKey) return run(() => doc && (doc.addLayer(doc.makeLayer(t("pt.layerN", { n: doc.layers.length + 1 }))), changed()));
    if (k === "n") return run(newDocDialog);
    if (k === "o") return run(openImages);
    if (k === "s") return run(() => doc && saveDoc(doc, e.shiftKey).then(changed));
    if (k === "e") return run(() => doc && (doc.mergeDown() || toast(t("pt.cantMerge"), "error"), changed()));
    if (k === "j") return run(() => layerVia(e.shiftKey));
    if (k === "t") return run(startTransform);
    if (k === "c") return run(() => copy(e.shiftKey));
    if (k === "x") return run(cut);
    if (k === "v") return run(() => paste(e.altKey));
    if (k === "a") return run(() => doc && (doc.selectAll(), changed()));
    if (k === "d") return run(() => doc && (doc.select(null, null), changed()));
    if (k === "i" && e.shiftKey) return run(() => doc && (doc.invertSelection(), changed()));
    if (k === "0") return run(() => doc && (fitView(doc), draw()));
    if (k === "1") return run(() => doc && zoomTo(1));
    if (k === "=" || k === "+") return run(() => doc && zoomCenter(1.25));
    if (k === "-") return run(() => doc && zoomCenter(0.8));
    if (k === "enter") return run(() => doc && sendDoc(doc));
    if (k === "backspace") return run(() => fillSelection(O.color2));
    return false;
  }
  if (k === "f5" && e.shiftKey) return run(fillDialog);
  if (k === "q" && !e.altKey && doc) return run(toggleQuickMask);
  if (e.altKey && k === "backspace") return run(() => fillSelection(O.color));
  if (e.shiftKey && k === "backspace") return run(contentFill);
  if (k === "delete" || k === "backspace") return run(clearSelection);
  if (k === "enter" && cropRect) return run(() => applyCrop());
  if (k === "escape") {
    if (popEl) return run(closePop);
    if (cropRect) return run(() => ((cropRect = null), buildOptions(), draw()));
    if (doc?.sel) return run(() => (doc!.select(null, null), changed()));
    return false;
  }
  if (k === "/") return run(() => doc?.layer() && (doc.setProps(doc.active, { lockAlpha: !doc.layer()!.lockAlpha }), changed()));
  if (sized(tool)) {
    const b = B();
    const brushChanged = () => (saveOpts(), buildOptions(), refreshBrushPanel(), draw());
    // [ ] size, Shift+[ ] hardness
    if (k === "[" && e.shiftKey) return run(() => ((b.hardness = Math.max(0, b.hardness - 10)), brushChanged()));
    if (k === "]" && e.shiftKey) return run(() => ((b.hardness = Math.min(100, b.hardness + 10)), brushChanged()));
    if (k === "[") return run(() => ((b.size = Math.max(1, Math.round(b.size / 1.15))), brushChanged()));
    if (k === "]") return run(() => ((b.size = Math.min(1000, Math.round(b.size * 1.15 + 1))), brushChanged()));
    // digits: opacity in tens (0 = 100%), Shift: flow
    if (/^\d$/.test(k) && BRUSH_TOOLS.has(tool)) {
      const v = k === "0" ? 100 : +k * 10;
      return run(() => (e.shiftKey ? (b.flow = v) : RETOUCH.has(tool) ? (O.strength = O.exposure = v) : (b.opacity = v), brushChanged()));
    }
  }
  if (k === "x") return run(() => {
    [O.color, O.color2] = [O.color2, O.color];
    saveOpts();
    renderColors();
  });
  if (k === "d") return run(() => {
    O.color = "#000000";
    O.color2 = "#ffffff";
    saveOpts();
    renderColors();
  });
  if (k.startsWith("arrow") && doc && tool === "move") {
    const n = e.shiftKey ? 10 : 1;
    const [dx, dy] = k === "arrowleft" ? [-n, 0] : k === "arrowright" ? [n, 0] : k === "arrowup" ? [0, -n] : [0, n];
    return run(() => nudge(dx, dy));
  }
  // tool letters pick a toolbar group; pressing it again (or Shift+letter) goes through the group's tools
  const def = TOOLS.find((x) => x.key.toLowerCase() === k);
  if (def) {
    const inGroup = TOOLS.filter((x) => x.group === def.group);
    const i = inGroup.findIndex((x) => x.id === tool);
    return run(() => setTool(i >= 0 || e.shiftKey ? inGroup[(i + 1) % inGroup.length].id : groupTool(def.group)));
  }
  return false;
}

/** The key by its position (KeyB -> "b", BracketLeft -> "["), so shortcuts work in any keyboard layout. */
const keyOf = keyName;

function nudge(dx: number, dy: number) {
  const d = doc!;
  if (!d.layer() || !movable()) return;
  const ids = moveSet();
  d.push(t("pt.tool.move"));
  for (const id of ids) d.layers[d.index(id)] = shiftLayer(d.layer(id)!, dx, dy);
  d.touch();
  changed();
}

window.addEventListener("keyup", (e) => {
  if (e.key === " " && spaceDown) {
    spaceDown = false;
    if (cv) setTool(tool);
  }
  if (e.key === "Alt" && altDown) {
    altDown = false;
    if (active) draw();
  }
});
// Alt held with the clone stamp shows where the source will be taken (a target cursor)
window.addEventListener("keydown", (e) => {
  if (e.key !== "Alt" || altDown) return;
  altDown = true;
  if (active && tool === "clone") {
    e.preventDefault();
    draw();
  }
});
window.addEventListener("blur", () => (altDown = false));

// ---------------------------------------------------------- build / show

export function buildPaint(): HTMLElement {
  cv = h("canvas", { class: "pt-canvas" });
  g = cv.getContext("2d")!;
  emptyEl = h(
    "div",
    { class: "pt-empty" },
    h("div", { class: "pt-empty-title" }, icon("paint", 22), t("pt.emptyTitle")),
    h("p", {}, t("pt.emptyText")),
    h(
      "div",
      { class: "pt-empty-btns" },
      h("button", { class: "btn primary", onclick: newDocDialog }, icon("plus", 14), t("pt.newDoc")),
      h("button", { class: "btn", onclick: openImages }, icon("open", 14), t("pt.openImage")),
      h("button", { class: "btn", onclick: () => paste(true) }, icon("clipboard", 14), t("pt.pasteScreenshot")),
      h("button", { class: "btn", onclick: () => frameFromVideo(true) }, icon("film", 14), t("pt.frameNew")),
    ),
  );
  stage = h("div", { class: "pt-stage" }, cv, emptyEl);
  infoEl = h("span", { class: "pt-info" });
  tabsEl = h("div", { class: "pt-tabs" });
  optsEl = h("div", { class: "pt-opts" });
  undoBtn = iconButton("undo", t("edit.undo"), () => void stepHistory("undo"));
  redoBtn = iconButton("redo", t("edit.redo"), () => void stepHistory("redo"));
  swPrimary = h("button", { class: "pt-sw pt-sw1", title: t("pt.primary"), "aria-label": t("pt.primary"), onclick: () => colorInput(false) });
  swSecondary = h("button", { class: "pt-sw pt-sw2", title: t("pt.secondary"), "aria-label": t("pt.secondary"), onclick: () => colorInput(true) });
  toolsEl = h(
    "div",
    { class: "pt-tools" },
    ...GROUPS.map((grp) => {
      const many = TOOLS.filter((x) => x.group === grp).length > 1;
      // the group's other tools: right-click, or hold the button
      let timer = 0;
      let held = false;
      const b = iconButton(toolDef(groupTool(grp)).icon, "", () => {
        if (!held) setTool(groupTool(grp));
        held = false;
      }, many ? "pt-toolbtn grp" : "pt-toolbtn");
      b.dataset.group = grp;
      if (many) {
        b.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          groupMenu(grp, b);
        });
        b.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          held = false;
          timer = window.setTimeout(() => {
            held = true;
            groupMenu(grp, b);
          }, 380);
        });
        for (const ev of ["pointerup", "pointerleave"]) b.addEventListener(ev, () => clearTimeout(timer));
      }
      return b;
    }),
    h("div", { class: "pt-sws" }, swSecondary, swPrimary),
    iconButton("arrowDown", t("pt.swap"), () => paintKey(new KeyboardEvent("keydown", { key: "x" })), "pt-swap"),
  );
  swatchesEl = h("div", { class: "pt-swatches" });
  const insertLbl = h("span", {}, t("pt.insert"));
  insertBtn = h("button", { class: "btn btn-sm primary", title: "Ctrl+Enter", onclick: () => (doc ? sendDoc(doc) : toast(t("pt.noDoc"), "error")) }, icon("send", 13), insertLbl);
  const header = h(
    "div",
    { class: "pt-head" },
    h(
      "div",
      { class: "pt-menus" },
      menu("menu.file", fileMenu),
      menu("menu.edit", editMenu),
      menu("pt.menu.image", imageMenu),
      menu("pt.menu.layer", layerMenu),
      menu("pt.menu.select", selectMenu),
      menu("pt.menu.filter", filterMenu),
      menu("pt.menu.view", viewMenu),
      menu("pt.menu.window", windowMenu),
    ),
    undoBtn,
    redoBtn,
    tabsEl,
    h("div", { class: "pt-head-r" }, infoEl, insertBtn),
  );
  sideEl = buildSide();
  root = h("section", { class: "paint", hidden: true, "aria-label": t("ws.paint") }, header, optsEl, h("div", { class: "pt-body" }, toolsEl, stage, sideEl));
  PaintDoc.label = () => lastCmd || t(toolDef(tool).label).replace(/…$/, "");
  // a handle for checking the editor from the dev tools (development builds only)
  if (import.meta.env.DEV)
    (window as unknown as Record<string, unknown>).__paint = {
      doc: () => doc,
      changed,
      setTool: (id: ToolId) => setTool(id),
      addMask,
      groupNow,
      newAdjustLayer,
      toggleClip,
      composite: () => doc && composite(doc),
      picture: () => doc && picture(doc),
      gest: () => gest,
      B: () => B(),
      filter: filterDialog,
      imageAdjust,
      selectSubject,
      menus: allMenus,
      addDoc,
      closeDoc,
      PaintDoc,
      O,
    };

  cv.addEventListener("pointerdown", onDown);
  cv.addEventListener("pointermove", onMove);
  cv.addEventListener("pointerup", onUp);
  cv.addEventListener("pointercancel", onUp);
  cv.addEventListener("pointerleave", () => {
    mouse = null;
    draw();
  });
  cv.addEventListener("dblclick", () => {
    if (mag) return closeMagnetic();
    if (tool === "pen") return ((penSub = null), draw());
    if (xf) applyTransform();
    else if (tool === "polyLasso" && poly) closePoly();
    else if (tool === "crop" && cropRect) applyCrop();
  });
  cv.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (suppressCtx) {
      suppressCtx = false;
      return;
    }
    if (!doc || gest) return;
    if (xf) return showMenu(e.clientX, e.clientY, xfMenu());
    if (BRUSH_TOOLS.has(tool)) return brushPopup(e.clientX, e.clientY);
    showMenu(e.clientX, e.clientY, canvasMenu(toDoc(e)));
  });
  cv.addEventListener(
    "wheel",
    (e) => {
      if (!doc) return;
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      if (e.ctrlKey || !e.shiftKey) zoomAt(Math.pow(1.0015, -e.deltaY), e.clientX - r.left, e.clientY - r.top);
      else {
        const v = view();
        v.x -= e.deltaY;
        draw();
      }
    },
    { passive: false },
  );
  new ResizeObserver(() => draw()).observe(stage);
  renderColors();
  setTool("brush");
  changed();
  setTimeout(() => void loadPlugins(scriptHost), 0);
  // pixels back from the scratch disk redraw the picture; files an earlier session left there go
  PaintDoc.refresh = () => changed();
  setTimeout(() => void clearScratch().catch(() => {}), 0);
  // an error anywhere: the open pictures are autosaved (at most every 30 s)
  let lastRescue = 0;
  const rescue = () => {
    if (!prefs.saveOnError || !docs.some((d) => d.dirty) || Date.now() - lastRescue < 30000) return;
    lastRescue = Date.now();
    void paintAutosave().then((ok) => ok && toast(t("pf.errorSaved"), "error"));
  };
  window.addEventListener("error", rescue);
  window.addEventListener("unhandledrejection", rescue);
  return root;
}

export function showPaint(on: boolean) {
  active = on;
  root.hidden = !on;
  if (on) {
    if (S.playing) pause();
    draw();
  } else finishText(true);
}

/** Files dropped on the window while Paint is open: placed as layers (or opened when nothing is open). */
export async function paintDrop(paths: string[]) {
  const imgs = paths.filter((p) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(p));
  const pf = paths.filter((p) => /\.nvpaint$/i.test(p));
  for (const p of paths.filter(isRaw)) {
    try {
      await openRaw(p);
    } catch (e) {
      toast(String(e), "error");
    }
  }
  for (const p of paths.filter(isOther)) {
    try {
      await openOtherFile(p);
    } catch (e) {
      toast(String(e), "error");
    }
  }
  for (const p of paths.filter((x) => /\.ps[db]$/i.test(x))) {
    try {
      addDoc(await openPsdFile(p));
    } catch (e) {
      toast(String(e), "error");
    }
  }
  for (const p of pf) {
    try {
      addDoc(await openDocFile(p));
    } catch (e) {
      toast(String(e), "error");
    }
  }
  if (!doc) {
    for (const p of imgs) {
      try {
        addDoc(await docFromFile(p));
      } catch (e) {
        toast(String(e), "error");
      }
    }
  } else await placeFiles(imgs);
}

/** Unsaved Paint documents (asked about before the window closes). */
export const paintDirty = () => docs.some((d) => d.dirty);

/** Autosaves changed pictures to Projects\Autosave\Paint (the app's autosave timer and window close call it). */
export async function paintAutosave(): Promise<boolean> {
  const ok = await autosaveDocs(docs);
  renderTabs();
  return ok;
}

/** On launch: reopens pictures that were not saved when the app closed. */
export async function restorePaint() {
  const restored = await restoreDocs();
  for (const d of restored) docs.push(d);
  if (!restored.length) return;
  if (!doc) setDoc(restored[0]);
  else changed();
  toast(t("auto.paintRestored", { n: restored.length }));
}
