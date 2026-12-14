// Paint's automatic tests: file formats written and read back, the undo history (with the scratch disk), 16-bit
// precision through filters and corrections, and a few pixel routines checked against plain versions. They run in a
// browser (canvases, WebGL): `npm run test:paint` opens this page in headless Chrome; in a dev server it is
// /tests/paint/index.html.
import { PaintDoc, canvas, cloneCanvas, ctx2d, floodMask, floodMaskDoc, historyLimits, isDeep, maskBounds, readPx, scratch, setDeep, writePx, type Px, type Override, type Rect } from "../../src/paint/doc";
import { decodePng16, encodePng16 } from "../../src/paint/png16";
import { readTiff, writeTiff } from "../../src/paint/tiff";
import { readPsd, writePsd } from "../../src/paint/psd";
import { openDocFile, serialize } from "../../src/paint/io";
import { FILTERS, cpuFilter, type FilterKind } from "../../src/paint/filters";
import { ADJ_KINDS, applyAdj, defaultAdj, toneFns } from "../../src/paint/adjust";
import { gpuAdj, gpuFilter, gpuUsable } from "../../src/paint/gpu";
import { liquifyEngine, type LqTool } from "../../src/paint/liquify";
import { labMerge, labPlane, toLabMode } from "../../src/paint/colormgmt";
import { heal, healAsync } from "../../src/paint/retouch";
import { catmullClark, cube, extrudeFaces, faceCenter, faceNormal, fill, deleteFaces, grid, insetFaces, loopCut, mirror, triangulate, uvSphere, vcount, type MeshData } from "../../src/scene3d/mesh";
import { evalTrack, setKey, type Track } from "../../src/scene3d/anim";
import { bevelEdges, cylinder, edges as meshEdges, fromTriangles } from "../../src/scene3d/mesh";
import { armatureObj, meshObj, type Scene3 } from "../../src/scene3d/model";
import { autoWeights, deform, poseMatrices, setPoseFrom } from "../../src/scene3d/rig";
import { markSeams, smartProject, unwrap, uvOverlap } from "../../src/scene3d/uv";
import { remesh } from "../../src/scene3d/mods";
import { titleScene } from "../../src/scene3d/titles";
import { registerFont } from "../../src/scene3d/text3d";
import { autoOrient, camCenter, corners, grayOf, lkTrack, mul3, mv3, placeCamera, placePoint, pyramid, solveCamera, tr3, type TrackIn } from "../../src/scene3d/track";
import { knifeApply } from "../../src/scene3d/knife";
import { convertModel } from "../../src/scene3d/rigimport";
import { applyFrame, defaultMat, finalMesh } from "../../src/scene3d/model";
import { objMatrix } from "../../src/scene3d/rig";
import { AutoRange, Hold, OneEuro } from "../../src/vtuber/filters";
import { Solver as VtSolver, bodyCheck as vtBodyCheck, handAtWrist as vtHandAtWrist, armTo as vtArmTo, shoulderPlaces as vtShoulders, oneEach as vtOneEach, calibFrom as vtCalibFrom, fingerCurls as vtCurls, fingerSpread as vtSpread, palmNormal as vtPalmNormal, handFromPicture as vtHandFromPicture, quantile as vtQuantile, restState as vtRest, visemesOf as vtVisemes, type Lm as VtLm, type TrackFrame as VtTrackFrame } from "../../src/vtuber/solve";
import { faceBox as vtFaceBox, headPos as vtHeadPos, nextCrop as vtNextCrop, uncrop as vtUncrop } from "../../src/vtuber/crop";
import { EYE_L as VT_EYE_L, EYE_R as VT_EYE_R, eyeOf as vtEyeOf, lipsOf as vtLipsOf } from "../../src/vtuber/facepts";
import { handsOf as vtHandsOf } from "../../src/vtuber/mpres";
import { WHOLE_MODELS as vtWholeModels, decodeHeatmap as vtDecodeHeatmap, decodeSimcc as vtDecodeSimcc, fromCut as vtFromCut, nextCut as vtNextCut, wholeToPose as vtWholeToPose } from "../../src/vtuber/wholebody";
import { HumanoidDriver as VtDriver, guessBone as vtGuessBone, mmdBone as vtMmdBone } from "../../src/vtuber/humanoid";
import { gltfAvatar as vtGltfAvatar, loadAvatar3D as vtLoad3D } from "../../src/vtuber/model3d";
import { applyChoice as vtApplyChoice, choiceOf as vtChoiceOf, dressModel as vtDressModel, fitScore as vtFitScore, groupOf as vtGroupOf, withoutEmptyMorphs as vtWithoutEmptyMorphs, withoutLamps as vtWithoutLamps } from "../../src/vtuber/fbxavatar";
import { mannequinVrm as vtMannequin } from "../../src/vtuber/mannequin";
import { Engine as VtEngine, normalizeVt as vtNormalize } from "../../src/vtuber/engine";
import { PuppetRig as VtPuppetRig, nekoPuppet as vtNeko, puppetView as vtPuppetView, roleOf as vtRoleOf } from "../../src/vtuber/puppet";
import { backlitOf as vtBacklitOf, levelsOf as vtLevels, localContrast as vtLocalContrast, lutOf as vtLut, tileMeans as vtTileMeans } from "../../src/vtuber/preproc";
import { levelOf as vtLevelOf, micLevels as vtMicLevels, micVisemes as vtMicVisemes, mixMouth as vtMixMouth } from "../../src/vtuber/mic";
import { EMOTE_LEN as VT_EMOTE_LEN, emotePose as vtEmotePose, gestureOf as vtGestureOf } from "../../src/vtuber/acts";
import { Cooldown as VtCooldown, actOf as vtActOf, parseIrc as vtParseIrc } from "../../src/vtuber/chat";
import { PerfGuard as VtPerfGuard } from "../../src/vtuber/perf";
import { normalizePresets as vtNormalizePresets, presetOf as vtPresetOf, putPreset as vtPutPreset, withPreset as vtWithPreset } from "../../src/vtuber/presets";
import { builtinProp as vtBuiltinProp, fixProp as vtFixProp, newProp as vtNewProp, normalizeProps as vtNormalizeProps } from "../../src/vtuber/props";
import { Springs as VtSprings } from "../../src/vtuber/springs";
import * as THREE3 from "three";
import { physicsReady } from "../../src/scene3d/sim";
import { particlesAt, hairGeometry } from "../../src/scene3d/particles";
import { defaultParticles } from "../../src/scene3d/model";
import { defaultBody, newScene } from "../../src/scene3d/model";
import { emptyObj, type Con } from "../../src/scene3d/model";
import { addShape, beginShapeEdit, endShapeEdit, mixShapes } from "../../src/scene3d/shapes";
import { childOfInverse, objWorld } from "../../src/scene3d/cons";
import { prepareExport } from "../../src/scene3d/rigexport";
import { writeFbx } from "../../src/scene3d/fbx";
import { clothAt, defaultCloth } from "../../src/scene3d/cloth";
import { flatPicture, flatStrokeBegin, flatStrokeEnd, flatStrokeMove, texStrokeBegin, texStrokeEnd, texStrokeMove } from "../../src/scene3d/texpaint";
import { paintTarget, takeStroke } from "../../src/scene3d/texlayers";
import { Builder } from "../../src/scene3d/build";
import type { Viewport } from "../../src/scene3d/view";
import { BRUSH_DEFAULT } from "../../src/paint/brush";
import { apertureFor, renderStill, shutterTimes } from "../../src/scene3d/render";
import { primitiveMesh } from "../../src/scene3d/model";
import { applyH, coverZoom, followQuad, homography, invH, rectPose, robustHomography, simApply, simInv, stabilise, type Sim2 } from "../../src/scene3d/planar";
import { distortN, undistortN } from "../../src/scene3d/track";
import { addLayer, heightToNormal, pic, primePic, rebuild } from "../../src/scene3d/texlayers";
import { bakeAO, bakeNormals } from "../../src/scene3d/texbake";
import { pbrSet } from "../../src/scene3d/pbr";
import { instancesOf, scatterSpots } from "../../src/scene3d/geonodes";
import { compileExpr, exprNames, newStrip, pushDown, stripToKeys } from "../../src/scene3d/nla";
import { boneMap, boneRole, retarget } from "../../src/scene3d/retarget";
import { clearFluidCaches, defaultDomain, defaultFlow, liquidAt, liquidCount, smokeAt, type SmokeFrame } from "../../src/scene3d/fluid";
import { collMembers, collShown, newCollection } from "../../src/scene3d/collections";
import { lodLevel } from "../../src/scene3d/build";
import { bounds } from "../../src/scene3d/mesh";
import type { Action } from "../../src/scene3d/model";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { composite, compNeeds, defaultComp, idAt, idMask, newCompNode, parseCube, FAR, type CompInputs } from "../../src/scene3d/comp";
import { chain, drawFrame, eraseAt, frameAt, lineArt, newGP, onionFrames, smoothStroke, strokeBands, strokeFills, thinStroke, type GPStroke } from "../../src/scene3d/gpencil";
import { defaultFx } from "../../src/scene3d/fastfx";
import { lightVolume, volumeMaterial } from "../../src/scene3d/volume";
import type { NodeGraph } from "../../src/scene3d/nodes";
import { defaultOcean } from "../../src/scene3d/ocean";
import { defaultMeta } from "../../src/scene3d/meta";
import { addMultiresLevel, beginMultires, endMultires } from "../../src/scene3d/multires";
import { modsKey } from "../../src/scene3d/model";
import { lightObj } from "../../src/scene3d/model";
import { defaultLines, lightSets, toonLevel, toonOver } from "../../src/scene3d/npr";
import { compileGraph, graphFromMat, newNode } from "../../src/scene3d/nodes";
import { dyntopo, isoRemesh, quadRemesh, toTriangles } from "../../src/scene3d/topo";
import { snapOnto } from "../../src/scene3d/mods";
import { bakeFrames, cacheGlb, readUsda } from "../../src/scene3d/cache";
import { writeUsda } from "../../src/scene3d/usdscene";
import { applyPose, capturePose, mirrorName } from "../../src/scene3d/poselib";
import { bendData, bendPicture } from "../../src/scene3d/lens";
import { smokeProxies } from "../../src/scene3d/volume";
import type { CapDevices } from "../../src/backend";
import { buildConfig as capBuildConfig, canvasSize as capCanvasSize, cornerRect as capCornerRect, dbToGain as capDbToGain, expandText as capExpandText, newLayer as capNewLayer, previewOf as capPreviewOf, normalizeSettings as capNormalize, pickEncoder as capPickEncoder, presetsOf as capPresetsOf, recordPath as capRecordPath, rectPx as capRectPx, sceneRun as capSceneRun, slotsOf as capSlotsOf, structureOf as capStructureOf, usable as capUsable, windowRect as capWindowRect, normCombo as capNormCombo, comboOf as capComboOf, comboLabel as capComboLabel, hotkeyList as capHotkeyList, setHotkey as capSetHotkey, cropTo as capCropTo, cleanCrop as capCleanCrop } from "../../src/capconfig";
import { dragTo as capDragTo } from "../../src/capscene";
import { Viewport as View3 } from "../../src/scene3d/view";
import { renderFrames } from "../../src/scene3d/render";
import { bodyKey } from "../../src/scene3d/sim";
import { setNodeSampler } from "../../src/scene3d/mods";
import { workerScene } from "../../src/scene3d/ahead";
import { evalMesh } from "../../src/scene3d/cache";
import { instTime, makeCrowd, strideOf, walkCrowd } from "../../src/scene3d/crowd";
import { defaultRagdoll } from "../../src/scene3d/model";

import { setWeightsSource } from "../../src/scene3d/denoise";
import { Denoiser, OIDN_WEIGHTS, parseTza, sha256, unetOnnx, type Tensor as DnTensor } from "../../src/scene3d/denoise";


import { startAhead, stopAhead, unstick } from "../../src/scene3d/ahead";
import { adoptSnaps, packSnaps, snapEnd, takeSnaps, unpackSnaps, type Snap } from "../../src/scene3d/simsnap";
import { bodiesUpTo, type BodySnap } from "../../src/scene3d/sim";
import type { ClothSnap } from "../../src/scene3d/cloth";
import { fluidReady, type FluidSnap } from "../../src/scene3d/fluid";
import { bgBusy, clearBg, isHeavy } from "../../src/scene3d/modbg";
import { stepAhead } from "../../src/scene3d/ahead";
import { bodiesReady, clearBodyCache } from "../../src/scene3d/sim";
import { clearClothCaches, clothReady } from "../../src/scene3d/cloth";



import { jointLoad } from "../../src/scene3d/sim";
import type { JointData } from "../../src/scene3d/model";
import { defaultRope, makeRope } from "../../src/scene3d/ropes";

import { RenderQueue, type QDeps, type QItem } from "../../src/scene3d/renderq";
import { tileGrid, tileNoise } from "../../src/scene3d/adaptive";
import { aovNames } from "../../src/scene3d/render";
import { cloneScene as cloneScene3, lookAt } from "../../src/scene3d/model";
import { inLayer, layerScene, newLayer } from "../../src/scene3d/layers";
import { keyMouth, mouthFrames, visemeKeys } from "../../src/scene3d/lipsync";
import { keyFromEnv, standOn } from "../../src/scene3d/plate";
import { Live } from "../../src/scene3d/live";
import { readAbc } from "../../src/scene3d/abc";
import { hairRest } from "../../src/scene3d/particles";
import { importUsd } from "../../src/scene3d/usdcomp";
import { abcBytes } from "../../src/scene3d/abcwrite";
import { usdaText, usdcBytes, usdzBytes } from "../../src/scene3d/usdwrite";
import { cacheLayer, sceneUsd } from "../../src/scene3d/usdscene";
import { readUsdcStage, usdzLayer, zipEntries } from "../../src/scene3d/usdc";
import { smokeLeaves, type SmokeLeaf } from "../../src/scene3d/volume";
import { foldPixels } from "../../src/scene3d/render";
import { applySss, sssForTracing } from "../../src/scene3d/sss";
import { readExr, writeExr } from "../../src/scene3d/exr";
import { assetOf, cryptoBits, cryptoExr, cryptoFloat, cryptoLayers, cryptoName, matKey, matteMembers, mm3 } from "../../src/scene3d/crypto";
import { motionPaths, onionGhosts, tweenPose } from "../../src/scene3d/animtools";
import type { Modifier, Obj3 } from "../../src/scene3d/model";
import { hookAssign } from "../../src/scene3d/mods2";
import { brokenJoints } from "../../src/scene3d/sim";
import { defaultJoint, defaultPhysics } from "../../src/scene3d/model";
import { fractureMesh, fractureObj } from "../../src/scene3d/fracture";
import { hairAt } from "../../src/scene3d/hairdyn";
import { DlQueue as GrabQueue, jobShare as grabJobShare } from "../../src/grab/queue";
import { archiveMediatype as grabArchiveMediatype, archiveSearchUrl as grabArchiveSearchUrl, booruTags as grabBooruTags, booruUrl as grabBooruUrl, commonsFilter as grabCommonsFilter, commonsUrl as grabCommonsUrl, ddgBlocked as grabDdgBlocked, ddgUrl as grabDdgUrl, extOf as grabExtOf, extsOf as grabExtsOf, fileNameOf as grabFileNameOf, fmtBytes as grabFmtBytes, fmtDur as grabFmtDur, giphyUrl as grabGiphyUrl, googleUrl as grabGoogleUrl, isPlaylistUrl as grabIsPlaylist, isYoutubeUrl as grabIsYoutube, kindOfExt as grabKindOfExt, linkHit as grabLinkHit, nameFromUrl as grabNameFromUrl, pageLinks as grabPageLinks, parseArchiveFiles as grabParseArchiveFiles, parseArchiveSearch as grabParseArchiveSearch, parseBooru as grabParseBooru, parseCommons as grabParseCommons, parseCurlMeter as grabParseCurlMeter, parseDdg as grabParseDdg, parseGiphy as grabParseGiphy, parseTagSuggest as grabParseTagSuggest, parseYtFile as grabParseYtFile, parseYtJson as grabParseYtJson, parseYtProgress as grabParseYtProgress, ratingAllowed as grabRatingAllowed, sanitizeName as grabSanitize, uniqueName as grabUnique, unescapeHtml as grabUnescape, webQuery as grabWebQuery, youtubeId as grabYoutubeId, ytError as grabYtError, ytInfoArgs as grabYtInfoArgs, ytPageArgs as grabYtPage, ytSearchTarget as grabYtSearch, ytdlpArgs as grabYtdlpArgs } from "../../src/grab/parse";
import { PlayQueue as MpQueue, filterTracks as mpFilter, fmtTime as mpFmtTime, isAudio as mpIsAudio, parseM3u as mpParseM3u, rng as mpRng, sortTracks as mpSort, toM3u as mpToM3u, trackFrom as mpTrackFrom } from "../../src/music/lib";
import { booruSuggestUrl as grabBooruSuggest, danbooruTagLimit as grabDanLimit, hitOrigin as grabHitOrigin, hoverSrc as grabHoverSrc, mergeHits as grabMergeHits, rememberUrl as grabRemember, viewOf as grabViewOf } from "../../src/grab/parse";
import { isPlayable as mpIsPlayable, isVideo as mpIsVideo, PLAY_EXT as mpPlayExt, EQ_BANDS as mpEqBands, EQ_PRESETS as mpEqPresets, eqHeadroom as mpEqHeadroom, eqPresetOf as mpEqPresetOf, groupAlbums as mpGroupAlbums, lrclibUrl as mpLrclibUrl, lyricAt as mpLyricAt, parseLrc as mpParseLrc, pickLrclib as mpPickLrclib, resamplePeaks as mpResample } from "../../src/music/lib";
import { decodeLatin as mpDecodeLatin, id3Size as mpId3Size, parseId3v1 as mpId3v1, parseId3v2 as mpId3v2, parseMkvAttachments as mpMkvAtt, parseMkvTags as mpMkvTags, parseMp4Moov as mpMoov, parseOggTags as mpOggTags, readTags as mpReadTags } from "../../src/music/tags";
import { authorKey as rcAuthorKey, isMix as rcIsMix, isJunk as rcJunk, librarySongs as rcSongs, mixArgs as rcMixArgs, mixEntries as rcEntries, pickSeeds as rcSeeds, rankRecs as rcRank, recStoreFrom as rcFrom, recsStale as rcStale, songKey as rcSongKey, joinRecs as rcJoin, recsLeave as rcLeaveOf } from "../../src/music/recs";
import { inDir as mvInDir, moveMap as mvMap, movedTo as mvTo, remapHistory as mvHist, remapKeys as mvKeys, remapSaved as mvSaved } from "../../src/music/relocate";
import { FORGOTTEN_AFTER as mxForgottenAfter, RECENT_MAX as mxRecentMax, buildMixes as mxBuild, dayOf as mxDayOf, emptyHistory as mxEmpty, historyFrom as mxFrom, notePlay as mxNote } from "../../src/music/mixes";
import { fmtAgo as ytFmtAgo, fmtCount as ytFmtCount, jsApiUrl as ytJsApi, parseYtDetails as ytDetails, parseYtMessage as ytMsg, splitText as ytSplit, ytCommand, ytDetailArgs } from "../../src/music/ytweb";
import { mergeFirst as settingsMergeFirst } from "../../src/settingsfile";
import { archiveText as grabArchiveText, entryIdOf as grabEntryIdOf, mediaIdOfPath as grabMediaIdOfPath, orderByEntries as grabOrderByEntries } from "../../src/grab/parse";
import { embedOf as grabEmbedOf, isFileExt as grabIsFileExt, licenseName as grabLicense, openverseUrl as grabOvUrl, parseOpenverse as grabParseOv, streamUrlOf as grabStreamUrl, ytStreamArgs as grabStreamArgs } from "../../src/grab/parse";
import { crossedCut as mpCrossed, endWithCuts as mpEndCuts, fmtCut as mpFmtCut, hashPrefix as mpHashPrefix, joinCuts as mpJoinCuts, keptLength as mpKept, nextCutStart as mpNextCut, normCuts as mpNormCuts, parseCut as mpParseCut, silentEdges as mpSilentEdges, skipTarget as mpSkipTarget, splitCuts as mpSplitCuts, sponsorCuts as mpSponsorCuts, sponsorUrl as mpSponsorUrl, startAfterCuts as mpStartCuts, youtubeIdOfPath as mpYtIdOfPath } from "../../src/music/trim";

const fromTri = (g: THREE3.BufferGeometry, out: { map?: Int32Array }) => fromTriangles(g.attributes.position.array, g.index ? g.index.array : null, null, out);

// ------------------------------------------------------------ a small runner

type Fn = () => void | Promise<void>;
const tests: [string, Fn][] = [];
const test = (name: string, fn: Fn) => tests.push([name, fn]);
class Fail extends Error {}
function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Fail(msg);
}
const below = (v: number, max: number, what: string) => ok(v <= max, `${what}: ${v} > ${max}`);
const above = (v: number, min: number, what: string) => ok(v >= min, `${what}: ${v} < ${min}`);

// ------------------------------------------------------------ helpers

/** A document with a colour gradient background and a half-transparent layer of shapes. */
function sampleDoc(w: number, h: number, depth: 8 | 16): PaintDoc {
  setDeep(depth === 16);
  const d = new PaintDoc("sample", w, h, "#ffffff", depth);
  const bg = d.layers[0].canvas;
  const px = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = (x / (w - 1)) * 255;
      px[i + 1] = (y / (h - 1)) * 255;
      px[i + 2] = 128 + (x - y) * 0.1;
      px[i + 3] = 255;
    }
  writePx(bg, px, w, h);
  const top = d.makeLayer("Shapes");
  const g = ctx2d(top.canvas);
  g.fillStyle = "rgba(200, 30, 90, 0.6)";
  g.fillRect(w * 0.1, h * 0.2, w * 0.4, h * 0.3);
  g.fillStyle = "rgb(20, 160, 60)";
  g.beginPath();
  g.arc(w * 0.7, h * 0.6, Math.min(w, h) * 0.2, 0, Math.PI * 2);
  g.fill();
  d.layers.push(top);
  d.active = top.id;
  d.touch();
  return d;
}
/** A 16-bit canvas holding a shallow gradient (values `from`…`from + span` across), whose levels 8 bits would merge. */
function shallow(w: number, h: number, from = 100, span = 16): HTMLCanvasElement {
  const c = canvas(w, h, true);
  const px = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = from + (x / w) * span;
      px[i + 3] = 255;
    }
  writePx(c, px, w, h);
  return c;
}
/** Largest difference between two pixel arrays, counting colour only where both are visible. */
function maxDiff(a: Px, b: Px): number {
  ok(a.length === b.length, `sizes differ: ${a.length} vs ${b.length}`);
  let m = 0;
  for (let i = 0; i < a.length; i += 4) {
    m = Math.max(m, Math.abs(a[i + 3] - b[i + 3]));
    if (a[i + 3] < 8 || b[i + 3] < 8) continue;
    for (let k = 0; k < 3; k++) m = Math.max(m, Math.abs(a[i + k] - b[i + k]));
  }
  return m;
}
/** Distinct red values along the middle row (in 1/1000 steps). */
function levels(c: HTMLCanvasElement): number {
  const p = readPx(c, 0, c.height >> 1, c.width, 1);
  const s = new Set<number>();
  for (let i = 0; i < p.length; i += 4) s.add(Math.round(p[i] * 1000));
  return s.size;
}
const layerPx = (d: PaintDoc) => d.layers.map((l) => readPx(l.canvas));
/** Two steps of a half float near white, on the 0…255 scale: what a 16-bit canvas may drift by when Chrome moves it
 * between the graphics card and memory. 8 bits would be off by up to 0.5. */
const HALF2 = 2 * 2 ** -11 * 255;

// ------------------------------------------------------------ file formats

test("16-bit PNG keeps 16 bits", async () => {
  setDeep(true);
  const c = shallow(2048, 8);
  const back = await decodePng16(await encodePng16(c));
  ok(back && isDeep(back), "decoded as a 16-bit canvas");
  below(maxDiff(readPx(c), readPx(back)), 0.01, "round trip error");
  // the canvas holds half floats: about 256 steps across this ramp (8 bits would give 17)
  above(levels(back), 200, "levels in a 16-step gradient");
});

test("TIFF 8-bit with layers", async () => {
  const d = sampleDoc(300, 200, 8);
  const tif = await writeTiff(d, { psd: await writePsd(d), alpha: true });
  const img = await readTiff(tif);
  ok(img, "the reader takes it");
  ok(img.layers && img.layers.length > 0, "Photoshop's layer block is there");
  below(maxDiff(readPx(d.flatten()), readPx(img.canvas)), 1, "composite");
});

test("TIFF 16-bit", async () => {
  const d = sampleDoc(300, 200, 16);
  const img = await readTiff(await writeTiff(d, { alpha: true }));
  ok(img?.deep, "read back as 16 bits");
  below(maxDiff(readPx(d.flatten()), readPx(img.canvas)), 0.05, "composite");
});

for (const depth of [8, 16] as const)
  test(`PSD ${depth}-bit layers`, async () => {
    const d = sampleDoc(320, 240, depth);
    const back = await readPsd(await writePsd(d), "back.psd");
    ok(back.depth === depth, `depth ${back.depth}`);
    ok(back.layers.length === d.layers.length, `${back.layers.length} layers`);
    ok(back.layers[1].name === "Shapes", `layer name "${back.layers[1].name}"`);
    const a = layerPx(d),
      b = layerPx(back);
    for (let i = 0; i < a.length; i++) below(maxDiff(a[i], b[i]), depth === 8 ? 2 : 0.25, `layer ${i}`);
  });

for (const depth of [8, 16] as const)
  test(`.nvpaint ${depth}-bit`, async () => {
    const d = sampleDoc(200, 150, depth);
    const back = await openDocFile("back.nvpaint", JSON.parse(await serialize(d)));
    ok(back.depth === depth, `depth ${back.depth}`);
    ok(back.layers.length === 2, `${back.layers.length} layers`);
    const a = layerPx(d),
      b = layerPx(back);
    // 16 bits: the opaque background exactly; the half-transparent layer within two half-float steps (Chrome
    // stores 16-bit canvases premultiplied in half floats)
    for (let i = 0; i < a.length; i++) below(maxDiff(a[i], b[i]), depth === 8 ? 1 : i === 0 ? 0.02 : HALF2, `layer ${i}`);
  });

// ------------------------------------------------------------ history

/** Paints a numbered stripe onto the active layer as one undo step. */
function edit(d: PaintDoc, n: number) {
  const l = d.layer()!;
  const c = canvas(d.w, d.h, d.depth === 16);
  const g = ctx2d(c);
  g.drawImage(l.canvas, 0, 0);
  g.fillStyle = `hsl(${n * 37}, 80%, 50%)`;
  g.fillRect(n * 7, 0, 6, d.h);
  d.push(`edit ${n}`);
  d.layers[d.index()] = { ...l, canvas: c };
  d.touch();
}

test("undo, redo and jumps bring the pixels back", () => {
  const d = sampleDoc(160, 100, 8);
  const snaps = [readPx(d.layer()!.canvas)];
  for (let n = 1; n <= 5; n++) {
    edit(d, n);
    snaps.push(readPx(d.layer()!.canvas));
  }
  for (let n = 4; n >= 0; n--) {
    ok(d.undo(), "undo");
    ok(maxDiff(readPx(d.layer()!.canvas), snaps[n]) === 0, `after undo to step ${n}`);
  }
  ok(d.redo(), "redo");
  ok(maxDiff(readPx(d.layer()!.canvas), snaps[1]) === 0, "after redo");
  d.goTo(4);
  ok(maxDiff(readPx(d.layer()!.canvas), snaps[4]) === 0, "after jumping to step 4");
});

for (const depth of [8, 16] as const)
  test(`scratch disk (${depth}-bit): old steps go to files and come back exact`, async () => {
    const files = new Map<string, Uint8Array>();
    const saved = { ...scratch, limits: { ...historyLimits } };
    Object.assign(scratch, {
      dir: "mem",
      used: 0,
      write: async (p: string, b: Uint8Array) => void files.set(p, b.slice()),
      read: async (p: string) => files.get(p)!,
      remove: async (p: string) => void files.delete(p),
    });
    const d = sampleDoc(200, 120, depth);
    // room for about two layer copies in memory
    historyLimits.bytes = 200 * 120 * (depth === 16 ? 8 : 4) * 2.5;
    try {
      const snaps = [readPx(d.layer()!.canvas)];
      for (let n = 1; n <= 8; n++) {
        edit(d, n);
        snaps.push(readPx(d.layer()!.canvas));
        await new Promise((r) => setTimeout(r, 0));
      }
      above(files.size, 1, "files written");
      for (let n = 7; n >= 0; n--) {
        await d.ready("undo");
        ok(d.undo(), "undo");
        const e = maxDiff(readPx(d.layer()!.canvas), snaps[n]);
        below(e, depth === 8 ? 0 : HALF2, `after undo to step ${n}`);
      }
      await d.ready(5);
      d.goTo(5);
      below(maxDiff(readPx(d.layer()!.canvas), snaps[5]), depth === 8 ? 0 : HALF2, "after jumping to step 5");
      d.dispose();
      await new Promise((r) => setTimeout(r, 0));
      ok(files.size === 0, `${files.size} files left after closing`);
    } finally {
      Object.assign(historyLimits, saved.limits);
      Object.assign(scratch, { dir: saved.dir, used: 0, write: saved.write, read: saved.read, remove: saved.remove });
    }
  });

// ------------------------------------------------------------ 16-bit precision

const keep16: FilterKind[] = ["median", "unsharp", "minimum", "lensCorrection", "spherize", "reduceNoise", "surfaceBlur", "dust"];
for (const k of keep16)
  test(`16-bit ${k} keeps the fine levels`, () => {
    setDeep(true);
    const out = cpuFilter(k, shallow(1024, 32), FILTERS[k].params.map((p) => p[3]), 0, { color: "#000000", color2: "#ffffff" });
    ok(isDeep(out), "the result is 16-bit");
    // a 16-step ramp: 8 bits would leave 17 levels
    above(levels(out), 150, "levels");
  });

test("16-bit curves stretch without banding", () => {
  setDeep(true);
  const a = defaultAdj("curves");
  a.cv![0] = [[0, 0], [16, 255], [255, 255]];
  const out = applyAdj(shallow(1024, 8, 0, 16), a);
  above(levels(out), 500, "levels after a 16× stretch");
});

test("8-bit median matches a plain median", () => {
  setDeep(false);
  const w = 48,
    h = 32,
    r = 2;
  const c = canvas(w, h, false);
  const px = new Uint8ClampedArray(w * h * 4);
  let seed = 7;
  for (let i = 0; i < px.length; i++) px[i] = (i & 3) === 3 ? 255 : (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  writePx(c, px, w, h);
  const out = readPx(cpuFilter("median", c, [r], 0, { color: "#000", color2: "#fff" }));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let k = 0; k < 3; k++) {
        const v: number[] = [];
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) v.push(px[(Math.min(h - 1, Math.max(0, y + dy)) * w + Math.min(w - 1, Math.max(0, x + dx))) * 4 + k]);
        v.sort((p, q) => p - q);
        ok(out[(y * w + x) * 4 + k] === v[v.length >> 1], `pixel ${x},${y}`);
      }
});

/** An opaque 8-bit canvas of random colours (the same every run). */
function noise8(w: number, h: number, seed = 7): HTMLCanvasElement {
  const c = canvas(w, h, false);
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i++) px[i] = (i & 3) === 3 ? 255 : (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  writePx(c, px, w, h);
  return c;
}

test("graphics card corrections match the CPU", () => {
  setDeep(false);
  // without WebGL 2 the editor uses the CPU, which the other tests cover
  if (!gpuUsable(96, 64)) return;
  const c = noise8(96, 64, 11);
  for (const kind of ADJ_KINDS) {
    const a = defaultAdj(kind);
    if (a.v.length) a.v[0] += 10;
    if (a.lv) a.lv[0] = [20, 120, 230, 10, 240];
    if (a.cv) a.cv[0] = [[0, 0], [90, 140], [255, 255]];
    const g = gpuAdj(c, a);
    ok(g, `${kind}: the graphics card gave nothing`);
    const p = readPx(g),
      q = readPx(applyAdj(c, a));
    if (kind === "threshold") {
      // a pixel right on the level may land either side
      let off = 0;
      for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i]) off++;
      below(off, (p.length / 4) * 0.01, "threshold: pixels on the other side");
      continue;
    }
    // tone tables, vibrance and hue/saturation are the CPU's own; the rest go through a 65-entry colour table
    below(maxDiff(p, q), toneFns(a) || kind === "vibrance" || kind === "hsl" ? 1 : 3, kind);
  }
});

test("graphics card median and dust & scratches match the CPU", () => {
  setDeep(false);
  if (!gpuUsable(48, 32)) return;
  const c = noise8(48, 32, 5);
  const cases: [FilterKind, number[]][] = [["median", [2]], ["median", [5]], ["dust", [2, 12]]];
  for (const [kind, v] of cases) {
    const g = gpuFilter(kind, c, v, 0, [[0, 0, 0], [255, 255, 255]]);
    ok(g, `${kind}: the graphics card gave nothing`);
    below(maxDiff(readPx(g), readPx(cpuFilter(kind, c, v, 0, { color: "#000000", color2: "#ffffff" }))), 1, `${kind} ${v.join(", ")}`);
  }
});

test("graphics card unsharp mask and high pass stay close to the canvas blur", () => {
  setDeep(false);
  if (!gpuUsable(160, 120)) return;
  // the card blurs with an exact gaussian, the 2D canvas with its own close one
  const c = sampleDoc(160, 120, 8).flatten();
  const cases: [FilterKind, number[]][] = [["highPass", [30]], ["highPass", [100]], ["unsharp", [100, 20, 0]], ["unsharp", [150, 10, 2]]];
  for (const [kind, v] of cases) {
    const g = gpuFilter(kind, c, v, 0, [[0, 0, 0], [255, 255, 255]]);
    ok(g, `${kind}: the graphics card gave nothing`);
    const p = readPx(g),
      q = readPx(cpuFilter(kind, c, v, 0, { color: "#000000", color2: "#ffffff" }));
    let sum = 0;
    for (let i = 0; i < p.length; i++) if ((i & 3) !== 3) sum += Math.abs(p[i] - q[i]);
    below(sum / ((p.length / 4) * 3), 1.5, `${kind} ${v.join(", ")}: mean difference`);
    below(maxDiff(p, q), 16, `${kind} ${v.join(", ")}: largest difference`);
  }
});

test("16-bit wand and grow over the whole picture match the flattened picture", () => {
  const d = sampleDoc(300, 200, 16);
  if (!gpuUsable(300, 200)) return;
  const flat = d.flatten();
  for (const [x, y, tol, contiguous] of [[20, 20, 4, true], [150, 100, 12, true], [150, 100, 12, false], [290, 190, 30, true]] as const) {
    const a = readPx(floodMaskDoc(d, x, y, tol, contiguous)),
      b = readPx(floodMask(flat, x, y, tol, contiguous));
    let bad = 0;
    for (let i = 3; i < a.length; i += 4) if (a[i] > 127 !== b[i] > 127) bad++;
    below(bad, 300 * 200 * 0.001, `at ${x}, ${y}, tolerance ${tol}${contiguous ? "" : ", not contiguous"}: pixels that differ`);
  }
  setDeep(false);
});

test("graphics card Liquify matches the CPU (8-bit and 16-bit)", () => {
  setDeep(false);
  if (!gpuUsable(80, 60)) return;
  const c8 = noise8(80, 60, 3);
  // a 16-bit picture with values between the 8-bit steps
  const c16 = canvas(80, 60, true);
  writePx(c16, Float32Array.from(readPx(c8), (v, i) => ((i & 3) === 3 ? v : v * 0.97 + 0.37)), 80, 60);
  const steps: [LqTool, number, number, [number, number]][] = [
    ["freeze", 60, 45, [0, 0]],
    ["warp", 30, 20, [4, 3]],
    ["warp", 34, 23, [4, 3]],
    ["twirlCw", 40, 30, [0, 0]],
    ["twirlCcw", 22, 18, [0, 0]],
    ["bloat", 20, 40, [0, 0]],
    ["pucker", 55, 25, [0, 0]],
    ["pushLeft", 45, 35, [-3, 2]],
    ["warp", 2, 58, [6, -4]],
    ["smooth", 38, 28, [0, 0]],
    ["reconstruct", 30, 22, [0, 0]],
    ["thaw", 62, 47, [0, 0]],
    ["warp", 58, 44, [5, -2]],
  ];
  for (const [src, tol] of [[c8, 2], [c16, 0.5]] as const) {
    const g = liquifyEngine(src, true);
    // a card without float buffers keeps Liquify on the CPU
    if (!g) return;
    const p = liquifyEngine(src, false)!;
    for (const e of [g, p]) for (const [lt, x, y, mv] of steps) e.dab(lt, x, y, 14, 0.6, 0.5, mv);
    const a = g.result();
    g.free();
    ok(a, "the graphics card gave nothing");
    ok(isDeep(a) === isDeep(src), "the result keeps the picture's depth");
    below(maxDiff(readPx(a), readPx(p.result()!)), tol, isDeep(src) ? "16-bit" : "8-bit");
  }
});

// ------------------------------------------------------------ other pixel routines

test("layer bounds (graphics card) match a full scan", () => {
  setDeep(false);
  const exact = (m: HTMLCanvasElement) => {
    const { width: w, height: h } = m;
    const d = readPx(m);
    let x0 = w,
      y0 = h,
      x1 = -1,
      y1 = -1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (d[(y * w + x) * 4 + 3] > 0) {
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x);
          y0 = Math.min(y0, y);
          y1 = y;
        }
    return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
  };
  const cases: [string, (g: CanvasRenderingContext2D) => void][] = [
    ["empty", () => {}],
    ["one faint pixel", (g) => ((g.fillStyle = "rgba(0,0,0,0.004)"), g.fillRect(1777, 911, 1, 1))],
    ["shapes", (g) => ((g.fillStyle = "#f00"), g.fillRect(13, 2201, 40, 40), g.fillRect(2333, 17, 5, 9))],
    ["edge to edge", (g) => ((g.fillStyle = "#0f0"), g.fillRect(0, 0, 2500, 2100))],
  ];
  // 16-bit canvases too: their bounds are always found on the graphics card
  for (const deep of [false, true])
    for (const [name, draw] of cases) {
      const c = canvas(2500, 2100, deep);
      draw(ctx2d(c));
      ok(JSON.stringify(maskBounds(c)) === JSON.stringify(exact(c)), `${name}${deep ? " (16-bit)" : ""}: ${JSON.stringify(maskBounds(c))} vs ${JSON.stringify(exact(c))}`);
    }
});

test("magic wand (graphics card) matches a plain flood fill, 8-bit and 16-bit", () => {
  setDeep(false);
  const w = 1100,
    h = 1000;
  const c = canvas(w, h, false);
  const g = ctx2d(c);
  g.fillStyle = "#3a6ea5";
  g.fillRect(0, 0, w, h);
  g.fillStyle = "rgba(200,40,40,0.5)";
  g.fillRect(100, 100, 600, 400);
  // close to the background colour, cut off from it by a dark line
  g.fillStyle = "#000";
  g.fillRect(0, 550, w, 3);
  g.fillStyle = "#3d72a8";
  g.fillRect(300, 600, 500, 300);
  g.clearRect(900, 50, 150, 150);
  // a noisy band, where the tolerance decides
  const band = readPx(c, 0, 800, 200, 200);
  let seed = 9;
  for (let i = 0; i < band.length; i++) band[i] = (i & 3) === 3 ? 255 : 100 + ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 26);
  writePx(c, band, 200, 200, 0, 800);
  const px = readPx(c);
  const plain = (x: number, y: number, tol: number, contiguous: boolean) => {
    const s = (y * w + x) * 4;
    const near = (i: number) => Math.abs(px[i * 4] - px[s]) <= tol && Math.abs(px[i * 4 + 1] - px[s + 1]) <= tol && Math.abs(px[i * 4 + 2] - px[s + 2]) <= tol && Math.abs(px[i * 4 + 3] - px[s + 3]) <= tol;
    const m = new Uint8Array(w * h);
    if (!contiguous) {
      for (let i = 0; i < m.length; i++) m[i] = near(i) ? 1 : 0;
      return m;
    }
    const stack = [y * w + x];
    m[y * w + x] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      const ix = i % w;
      for (const j of [ix > 0 ? i - 1 : -1, ix < w - 1 ? i + 1 : -1, i - w, i + w])
        if (j >= 0 && j < m.length && !m[j] && near(j)) {
          m[j] = 1;
          stack.push(j);
        }
    }
    return m;
  };
  const cases: [number, number, number, boolean][] = [
    [50, 50, 2, true],
    [50, 50, 4, true],
    [50, 50, 4, false],
    [400, 300, 0, true],
    [950, 100, 0, true],
    [100, 900, 20, true],
    [100, 900, 20, false],
  ];
  for (const deep of [false, true]) {
    const src = deep ? canvas(w, h, true) : c;
    if (deep) ctx2d(src).drawImage(c, 0, 0);
    for (const [x, y, tol, contiguous] of cases) {
      const got = readPx(floodMask(src, x, y, tol, contiguous));
      const want = plain(x, y, tol, contiguous);
      let bad = 0;
      for (let i = 0; i < want.length; i++) if ((got[i * 4 + 3] > 127 ? 1 : 0) !== want[i]) bad++;
      ok(bad === 0, `${deep ? "16-bit" : "8-bit"} wand at ${x}, ${y}, tolerance ${tol}${contiguous ? "" : ", not contiguous"}: ${bad} pixels differ`);
    }
  }
});

test("a Lab channel edit leaves untouched pixels exact", () => {
  const d = sampleDoc(200, 100, 8);
  toLabMode(d);
  const src = d.layers[0].canvas;
  const before = labPlane(d, src, 0);
  const plane = labPlane(d, src, 0);
  // the left half darker in L
  const g = ctx2d(plane);
  g.fillStyle = "#000000";
  g.fillRect(0, 0, 100, 100);
  const out = readPx(labMerge(d, src, plane, 0, before)),
    inp = readPx(src);
  let same = true,
    darker = true;
  for (let y = 0; y < 100; y++)
    for (let x = 0; x < 200; x++) {
      const i = (y * 200 + x) * 4;
      if (x >= 100) same &&= out[i] === inp[i] && out[i + 1] === inp[i + 1] && out[i + 2] === inp[i + 2];
      else darker &&= out[i] + out[i + 1] + out[i + 2] <= inp[i] + inp[i + 1] + inp[i + 2] + 1;
    }
  ok(same, "pixels outside the edit changed");
  ok(darker, "the edited half is not darker");
});

// ------------------------------------------------------------ run

test("content-aware fill of an empty layer: from the picture below, or nothing when all is empty", () => {
  const W = 200,
    H = 150;
  const pic = canvas(W, H);
  const x = ctx2d(pic);
  x.fillStyle = "#8a9";
  x.fillRect(0, 0, W, H);
  x.fillStyle = "#c33";
  for (let i = 0; i < 12; i++) x.fillRect((i * 37) % W, (i * 23) % H, 14, 14);
  const empty = canvas(W, H);
  const hole = canvas(W, H);
  ctx2d(hole).fillRect(60, 40, 80, 60);
  const b: [number, number, number, number] = [60, 40, 80, 60];
  // the only layer, and it is empty: nothing to copy, and no time spent on it
  const t0 = performance.now();
  ok(heal(empty, hole, b, { sample: () => empty }) === null, "an empty picture gives nothing");
  below(performance.now() - t0, 200, "ms on an empty picture");
  // an empty layer over a picture: the hole is filled from the picture, the rest of the layer stays empty
  const out = heal(empty, hole, b, { sample: () => pic });
  ok(out, "a fill over a picture");
  const a = ctx2d(out).getImageData(0, 0, W, H).data;
  let inside = 0,
    outside = 0;
  for (let y = 0; y < H; y++)
    for (let xx = 0; xx < W; xx++) {
      const al = a[(y * W + xx) * 4 + 3];
      if (xx >= 60 && xx < 140 && y >= 40 && y < 100) inside += al === 255 ? 1 : 0;
      else outside += al ? 1 : 0;
    }
  ok(inside === 80 * 60, `opaque pixels in the hole: ${inside} of ${80 * 60}`);
  ok(outside === 0, `pixels outside the hole: ${outside}`);
});

/** Left half red, right half blue, a hole across the middle line. */
function halves(W: number, H: number) {
  const pic = canvas(W, H);
  const x = ctx2d(pic);
  x.fillStyle = "#e01010";
  x.fillRect(0, 0, W / 2, H);
  x.fillStyle = "#1010e0";
  x.fillRect(W / 2, 0, W / 2, H);
  const hole = canvas(W, H);
  ctx2d(hole).fillRect(W / 2 - 30, H / 2 - 20, 60, 40);
  return { pic, hole, b: [W / 2 - 30, H / 2 - 20, 60, 40] as [number, number, number, number] };
}
const blueShare = (c: HTMLCanvasElement, b: [number, number, number, number]) => {
  const a = ctx2d(c).getImageData(b[0], b[1], b[2], b[3]).data;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i + 2] > 128 && a[i] < 128) n++;
  return n / (b[2] * b[3]);
};

test("content-aware fill takes patches only from the sampling area", () => {
  const { pic, hole, b } = halves(240, 160);
  // the sampling area: the right (blue) half only
  const allow = canvas(240, 160);
  ctx2d(allow).fillRect(120, 0, 120, 160);
  const out = heal(pic, hole, b, { allow });
  ok(out, "a fill");
  above(blueShare(out, b), 0.99, "blue share of the hole");
});

test("content-aware fill with every adaptation stays in range", () => {
  const { pic, hole, b } = halves(240, 160);
  const out = heal(pic, hole, b, { adapt: { color: 60, rotate: 180, scale: true, mirror: true } });
  ok(out, "a fill");
  const a = ctx2d(out).getImageData(b[0], b[1], b[2], b[3]).data;
  for (let i = 0; i < a.length; i += 4) ok(a[i + 3] === 255, `opaque at ${i / 4}`);
});

test("content-aware fill in the background: same as on the page, and it can be cancelled", async () => {
  const { pic, hole, b } = halves(240, 160);
  const here = heal(pic, hole, b)!;
  let last = 0;
  const there = await healAsync(pic, hole, b, {}, (f) => (last = f));
  ok(there, "a fill from the worker");
  const A = ctx2d(here).getImageData(0, 0, 240, 160).data,
    B = ctx2d(there).getImageData(0, 0, 240, 160).data;
  let diff = 0;
  for (let i = 0; i < A.length; i++) diff = Math.max(diff, Math.abs(A[i] - B[i]));
  below(diff, 0, "largest difference");
  above(last, 0.5, "last progress");
  const ac = new AbortController();
  const p = healAsync(pic, hole, b, {}, undefined, ac.signal);
  ac.abort();
  let cancelled = false;
  try {
    await p;
  } catch (e) {
    cancelled = e instanceof DOMException && e.name === "AbortError";
  }
  ok(cancelled, "cancelled with an AbortError");
});

test("spot healing with all layers takes its patches from what is visible", () => {
  const { pic, hole, b } = halves(240, 160);
  // the layer: red everywhere; what is visible: the blue right half only matters with a sampling area there
  const layer = canvas(240, 160);
  const x = ctx2d(layer);
  x.fillStyle = "#e01010";
  x.fillRect(0, 0, 240, 160);
  const allow = canvas(240, 160);
  ctx2d(allow).fillRect(120, 0, 120, 160);
  const own = heal(layer, hole, b, { sample: () => pic, allow })!;
  below(blueShare(own, b), 0, "blue from the layer itself");
  const all = heal(layer, hole, b, { sample: () => pic, sampleAll: true, allow })!;
  above(blueShare(all, b), 0.99, "blue share with all layers");
});

test("a stroke sends and redraws only what changed, and the screen matches a full redraw", () => {
  for (const depth of [8, 16] as const) {
    const d = sampleDoc(400, 300, depth);
    const top = d.layer()!;
    const live = cloneCanvas(top.canvas);
    const screen = canvas(d.w, d.h, false);
    const x = ctx2d(screen);
    const ov: Override = { id: top.id, canvas: live };
    d.compose(x, ov);
    // what a full redraw of the same pixels shows (a new canvas, so nothing cached is used)
    const full = () => {
      const c = canvas(d.w, d.h, false);
      d.compose(ctx2d(c), { id: top.id, canvas: cloneCanvas(live) });
      return readPx(c);
    };
    const step = (paint: Rect, told: Rect | null) => {
      const g = ctx2d(live);
      g.fillStyle = "rgba(20, 60, 230, 0.7)";
      g.fillRect(...paint);
      ov.dirty = told;
      if (told) {
        x.clearRect(...told);
        d.compose(x, ov, told);
      }
      ov.dirty = null;
    };
    step([30, 40, 50, 30], [30, 40, 50, 30]);
    step([300, 200, 60, 60], [290, 190, 80, 80]);
    below(maxDiff(readPx(screen), full()), 1, `${depth}-bit: screen after partial redraws`);
    // a change it is not told about stays off the screen: the partial path really ran
    step([150, 150, 20, 20], [0, 0, 10, 10]);
    above(maxDiff(readPx(screen), full()), 50, `${depth}-bit: untold change shown`);
    step([150, 150, 20, 20], [150, 150, 20, 20]);
    below(maxDiff(readPx(screen), full()), 1, `${depth}-bit: screen once told`);
    // the stroke ends: the canvas becomes the layer's, and its texture is sent whole again
    ctx2d(live).fillRect(5, 250, 30, 30);
    d.layers[d.index(top.id)] = { ...top, canvas: live };
    d.touch();
    const after = canvas(d.w, d.h, false);
    d.compose(ctx2d(after));
    below(maxDiff(readPx(after), full()), 1, `${depth}-bit: settled layer`);
  }
});

// ------------------------------------------------------------ 3D tab: meshes and keyframes

/** Closed and consistently wound: every edge runs once each way. */
function closedMesh(m: MeshData, what: string) {
  const dir = new Map<string, number>();
  for (const f of m.f)
    for (let i = 0; i < f.length; i++) {
      const k = `${f[i]}>${f[(i + 1) % f.length]}`;
      dir.set(k, (dir.get(k) ?? 0) + 1);
    }
  for (const [k, n] of dir) {
    ok(n === 1, `${what}: edge ${k} runs the same way twice`);
    const [a, b] = k.split(">");
    ok(dir.get(`${b}>${a}`) === 1, `${what}: edge ${k} has no partner (hole or flipped face)`);
  }
}
/** Every face of a shape around the origin faces outwards. */
function outward(m: MeshData, what: string) {
  m.f.forEach((f, i) => {
    const n = faceNormal(m, f),
      c = faceCenter(m, f);
    ok(n[0] * c[0] + n[1] * c[1] + n[2] * c[2] > 0, `${what}: face ${i} faces inwards`);
  });
}

test("3D: primitives are closed and face outwards", () => {
  const c = cube();
  ok(vcount(c) === 8 && c.f.length === 6, "cube: 8 vertices, 6 faces");
  closedMesh(c, "cube");
  outward(c, "cube");
  const s = uvSphere(1, 16, 8);
  closedMesh(s, "sphere");
  outward(s, "sphere");
  ok(triangulate(c, 0).face.length === 12, "cube: 12 triangles");
});

test("3D: extrude, inset, loop cut and fill keep the mesh closed", () => {
  const c = cube();
  const top = c.f.findIndex((f) => faceNormal(c, f)[1] > 0.9);
  const moved = extrudeFaces(c, new Set([top]));
  ok(vcount(c) === 12 && c.f.length === 10, `extrude: ${vcount(c)} vertices, ${c.f.length} faces (12, 10)`);
  ok(moved.size === 4, "extrude: four new corners");
  for (const v of moved) c.v[v * 3 + 1] += 1;
  closedMesh(c, "extruded");
  outward(c, "extruded");

  const d = cube();
  insetFaces(d, new Set([0]), 0.3);
  ok(d.f.length === 10 && vcount(d) === 12, "inset: 10 faces, 12 vertices");
  closedMesh(d, "inset");

  const e = cube();
  const f0 = e.f[0];
  const cut = loopCut(e, f0[0], f0[1]);
  ok(cut.size === 4, `loop cut: ${cut.size} new vertices (4)`);
  ok(e.f.length === 10, `loop cut: ${e.f.length} faces (10)`);
  closedMesh(e, "loop cut");
  outward(e, "loop cut");

  const g = cube();
  const gone = g.f[2].slice();
  deleteFaces(g, new Set([2]), false);
  ok(fill(g, new Set(gone)), "fill: made a face");
  closedMesh(g, "filled");
});

test("3D: subdivision and mirror", () => {
  const s = catmullClark(cube());
  ok(vcount(s) === 26 && s.f.length === 24, `subdivided cube: ${vcount(s)} vertices, ${s.f.length} faces (26, 24)`);
  closedMesh(s, "subdivided");
  outward(s, "subdivided");
  // a grid with a column of vertices on x = 0: the mirrored copy shares them
  const m = mirror(grid(2, 2, 1), 0);
  ok(vcount(m) === 10 && m.f.length === 4, `mirror: ${vcount(m)} vertices, ${m.f.length} faces (10, 4)`);
});

test("3D: keyframes: smooth keys do not overshoot, linear and constant ones are exact", () => {
  const tr: Track = { obj: "a", prop: "pos", keys: [] };
  setKey(tr, 0, [0]);
  setKey(tr, 10, [10]);
  setKey(tr, 20, [10]);
  let prev = -1;
  for (let f = 0; f <= 20; f += 0.5) {
    const v = evalTrack(tr, f)![0];
    ok(v >= prev - 1e-9, `smooth: falls back at frame ${f}`);
    ok(v <= 10 + 1e-9, `smooth: overshoots at frame ${f} (${v})`);
    prev = v;
  }
  ok(Math.abs(evalTrack(tr, 15)![0] - 10) < 1e-9, "smooth: holds between equal keys");
  tr.keys[0].e = "linear";
  ok(Math.abs(evalTrack(tr, 5)![0] - 5) < 1e-9, "linear: halfway is 5");
  tr.keys[0].e = "const";
  ok(evalTrack(tr, 9.9)![0] === 0, "constant: holds until the next key");
  ok(evalTrack(tr, -5)![0] === 0 && evalTrack(tr, 99)![0] === 10, "before the first and after the last key");
});

test("3D: knife cuts across a face and on through the next one", () => {
  const prep = () => {
    const m = cube(1);
    const top = m.f.findIndex((f) => faceNormal(m, f)[1] > 0.9);
    const [c0, c1, c2, c3] = m.f[top];
    const side = m.f.findIndex((f, i) => i !== top && f.includes(c2) && f.includes(c3));
    const sf = m.f[side];
    const k = sf.indexOf(c2) === (sf.indexOf(c3) + 1) % 4 ? sf.indexOf(c2) : sf.indexOf(c3);
    return { m, c0, c1, c2, c3, opp: [sf[(k + 1) % 4], sf[(k + 2) % 4]] as [number, number], top };
  };
  const a = prep();
  const cut = knifeApply(a.m, [
    { kind: "edge", a: a.c0, b: a.c1, t: 0.5 },
    { kind: "edge", a: a.c2, b: a.c3, t: 0.5 },
  ]);
  closedMesh(a.m, "knife across one face");
  ok(vcount(a.m) === 10 && a.m.f.length === 7 && cut.size === 2, `one face: ${vcount(a.m)} vertices, ${a.m.f.length} faces (10, 7)`);
  const b = prep();
  const c = faceCenter(b.m, b.m.f[b.top]);
  knifeApply(b.m, [
    { kind: "face", f: b.top, p: [c[0] + 0.2, c[1], c[2] + 0.1] },
    { kind: "edge", a: b.c0, b: b.c1, t: 0.5 },
    { kind: "face", f: b.top, p: c },
    { kind: "edge", a: b.c2, b: b.c3, t: 0.5 },
    { kind: "edge", a: b.opp[0], b: b.opp[1], t: 0.5 },
  ]);
  closedMesh(b.m, "knife over two faces");
  outward(b.m, "knife over two faces");
  ok(vcount(b.m) === 12 && b.m.f.length === 8, `two faces: ${vcount(b.m)} vertices, ${b.m.f.length} faces (12, 8)`);
});

test("3D: an imported skinned model bends with its animation exactly as in the file", () => {
  // a rig under a moved, scaled node; bone axes not along the bones; a column bound to two bones
  const top = new THREE3.Group();
  top.position.set(1, 0, -2);
  top.scale.setScalar(2);
  top.rotation.y = 0.4;
  const b0 = new THREE3.Bone();
  b0.name = "Root";
  b0.rotation.set(0.3, 0.2, -0.1);
  const b1 = new THREE3.Bone();
  b1.name = "Tip";
  b1.position.set(0.1, 1, 0.05);
  b1.rotation.set(-0.2, 0.5, 0.1);
  b0.add(b1);
  const geo = new THREE3.CylinderGeometry(0.2, 0.2, 2, 8, 8).translate(0, 1, 0);
  const pos = geo.attributes.position;
  const si: number[] = [],
    sw: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    const w = Math.min(1, Math.max(0, pos.getY(i) - 0.5));
    si.push(0, 1, 0, 0);
    sw.push(1 - w, w, 0, 0);
  }
  geo.setAttribute("skinIndex", new THREE3.Uint16BufferAttribute(si, 4));
  geo.setAttribute("skinWeight", new THREE3.Float32BufferAttribute(sw, 4));
  const sm = new THREE3.SkinnedMesh(geo, new THREE3.MeshStandardMaterial());
  sm.position.set(0, 0, 0.3);
  top.add(b0, sm);
  const root = new THREE3.Group();
  root.add(top);
  root.updateMatrixWorld(true);
  sm.bind(new THREE3.Skeleton([b0, b1]));
  const q1 = new THREE3.Quaternion().setFromEuler(b1.rotation);
  const q2 = q1.clone().multiply(new THREE3.Quaternion().setFromAxisAngle(new THREE3.Vector3(0, 0, 1), 1.2));
  const clip = new THREE3.AnimationClip("Bend", 1, [
    new THREE3.QuaternionKeyframeTrack(`${b1.uuid}.quaternion`, [0, 1], [...q1.toArray(), ...q2.toArray()]),
    new THREE3.VectorKeyframeTrack(`${b0.uuid}.position`, [0, 1], [0, 0, 0, 0.3, 0, 0]),
  ]);
  const res = convertModel(root, [clip], "rig", 10, () => defaultMat());
  const arm = res.objs.find((o) => o.kind === "armature");
  const mob = res.objs.find((o) => o.skin);
  ok(!!arm && !!mob && arm.arm!.bones.length === 2 && mob.skin === arm.id, "an armature with two bones, the mesh bound to it");
  ok(res.clips.length === 1 && res.clips[0].frames === 10, "one clip of 10 frames");
  const scene = { name: "t", objs: res.objs, tracks: res.clips[0].tracks, cam: null, frame: 1, start: 0, end: 10, fps: 10 } as unknown as Scene3;
  // three.js's own bending at 0.5 s
  const mixer = new THREE3.AnimationMixer(root);
  mixer.clipAction(clip).play();
  const first: THREE3.Vector3[] = [];
  let moved = 0;
  for (const f of [0, 5, 10]) {
    mixer.setTime(f / 10);
    root.updateMatrixWorld(true);
    applyFrame(scene, f);
    const bent = deform(scene, mob, finalMesh(mob)!)!;
    const mw = objMatrix(scene, mob);
    let worst = 0;
    const map: { map?: Int32Array } = {};
    fromTri(geo, map);
    const tmp = new THREE3.Vector3();
    for (let i = 0; i < pos.count; i++) {
      sm.getVertexPosition(i, tmp);
      tmp.applyMatrix4(sm.matrixWorld);
      const v = map.map![i];
      const our = new THREE3.Vector3(bent.v[v * 3], bent.v[v * 3 + 1], bent.v[v * 3 + 2]).applyMatrix4(mw);
      worst = Math.max(worst, our.distanceTo(tmp));
      if (f === 0) first.push(tmp.clone());
      else moved = Math.max(moved, tmp.distanceTo(first[i]));
    }
    below(worst, 1e-3, `frame ${f}: largest gap to three.js's skinning`);
  }
  ok(moved > 0.5, `the animation moves the mesh (${moved.toFixed(2)})`);
});

test("3D: a rigid box falls onto the floor and rests on it; going back to the start puts it back", async () => {
  await physicsReady();
  const s = newScene("phys", { cube: "Cube", light: "Light", camera: "Camera" });
  const box = s.objs[0];
  box.pos = [0, 3, 0];
  box.rot = [20, 10, 30];
  box.body = { ...defaultBody("active"), shape: "box" };
  const floor = meshObj("Floor", cube(1));
  floor.scl = [10, 0.1, 10];
  floor.body = { ...defaultBody("passive"), shape: "box" };
  s.objs.push(floor);
  s.start = 1;
  s.end = 150;
  const half = Math.max(...box.mesh!.v.filter((_, i) => i % 3 === 1));
  const floorTop = 0.1 * Math.max(...floor.mesh!.v.filter((_, i) => i % 3 === 1));
  applyFrame(s, 1);
  ok(box.pos[1] === 3, "frame 1: at its start");
  applyFrame(s, 20);
  ok(box.pos[1] < 3 && box.pos[1] > floorTop, `frame 20: falling (${box.pos[1].toFixed(3)})`);
  applyFrame(s, 150);
  ok(Math.abs(box.pos[1] - (floorTop + half)) < 0.03, `frame 150: resting on the floor (${box.pos[1].toFixed(3)} vs ${(floorTop + half).toFixed(3)})`);
  const r = box.rot.map((a) => ((((a % 90) + 135) % 90) - 45));
  ok(Math.abs(r[0]) < 2 && Math.abs(r[2]) < 2, `lies flat (${box.rot.map((a) => a.toFixed(1)).join(", ")})`);
  applyFrame(s, 1);
  ok(box.pos[1] === 3 && box.rot[0] === 20, "back at the start");
  // moving it by hand at the start makes a new starting point
  box.pos = [0, 6, 0];
  applyFrame(s, 1);
  ok(box.body!.rest!.pos[1] === 6, "a new starting point");
  applyFrame(s, 10);
  ok(box.pos[1] > 4, `falls from the new place (${box.pos[1].toFixed(3)})`);
});

test("3D: particles fall under gravity as they should and bounce on a collision floor", () => {
  const s = newScene("parts", { cube: "Cube", light: "Light", camera: "Camera" });
  s.start = 1;
  s.end = 200;
  const em = meshObj("Emitter", grid(2, 4, 4));
  em.pos = [0, 5, 0];
  const ps = { ...defaultParticles("P"), count: 200, start: 1, end: 1, life: 1000, lifeRand: 0, normal: 0, rand: 0 };
  em.parts = [ps];
  s.objs.push(em);
  const f31 = particlesAt(s, em, ps, 31);
  ok(f31.n === 200, `all born and alive (${f31.n})`);
  let y = 0;
  for (let i = 0; i < f31.n; i++) y += f31.pos[i * 3 + 1];
  y /= f31.n;
  ok(Math.abs(y - (5 - 0.5 * 9.81)) < 0.06, `fell 4.9 m in one second (y ${y.toFixed(3)})`);
  // a floor
  const floor = meshObj("Floor", grid(20, 1, 1));
  floor.collision = { bounce: 0.5, friction: 0.1, kill: false };
  s.objs.push(floor);
  const f120 = particlesAt(s, em, ps, 120);
  let low = Infinity;
  for (let i = 0; i < f120.n; i++) low = Math.min(low, f120.pos[i * 3 + 1]);
  ok(f120.n === 200 && low > -1e-3, `none falls through the floor (lowest ${low.toFixed(4)})`);
  // hair: strands hang down from the surface
  const hp = { ...defaultParticles("H", "hair"), count: 50, segs: 4 };
  const hg = hairGeometry(em, hp, new THREE3.Vector3(0, -1, 0));
  ok(hg.attributes.position.count === 50 * 5 * 3, `hair has ${hg.attributes.position.count} points`);
});

test("3D: bevel keeps the mesh closed (one edge, and every edge of a cube)", () => {
  const one = cube(1);
  const [a, b2] = meshEdges(one)[0];
  bevelEdges(one, new Set([a, b2]), 0.1);
  closedMesh(one, "bevel one edge");
  ok(vcount(one) === 12 && one.f.length === 9, `one edge: ${vcount(one)} vertices, ${one.f.length} faces (12, 9)`);
  const all = cube(1);
  bevelEdges(all, new Set(Array.from({ length: 8 }, (_, i) => i)), 0.1);
  closedMesh(all, "bevel all edges");
  outward(all, "bevel all edges");
  ok(vcount(all) === 24 && all.f.length === 26, `all edges: ${vcount(all)} vertices, ${all.f.length} faces (24, 26)`);
});

test("3D: UV unwrap lays a flat grid out without distortion, smart projection packs a cube", () => {
  const g = grid(2, 4, 4);
  unwrap(g);
  ok(!!g.uv && g.uv.length === g.f.length, "grid has UVs per face");
  let x0 = 9, x1 = -9, y0 = 9, y1 = -9;
  for (const u of g.uv!) for (let i = 0; i < u.length; i += 2) (x0 = Math.min(x0, u[i])), (x1 = Math.max(x1, u[i])), (y0 = Math.min(y0, u[i + 1])), (y1 = Math.max(y1, u[i + 1]));
  ok(x0 >= -1e-6 && y0 >= -1e-6 && x1 <= 1 + 1e-6 && y1 <= 1 + 1e-6, "grid UVs inside 0…1");
  ok(Math.abs((x1 - x0) / (y1 - y0) - 1) < 0.02, `square grid stays square (${((x1 - x0) / (y1 - y0)).toFixed(3)})`);
  // a sphere cut along one meridian opens into one flat piece (not a line)
  const sp = uvSphere(1, 24, 12);
  const mer = new Set<number>();
  for (let i = 0; i < vcount(sp); i++) if (Math.abs(sp.v[i * 3]) < 1e-6 && sp.v[i * 3 + 2] <= 1e-6) mer.add(i);
  markSeams(sp, mer, true);
  ok(unwrap(sp) === 1, "sphere: one island");
  let a0 = 9, a1 = -9, b0 = 9, b1 = -9;
  for (const u of sp.uv!) for (let i = 0; i < u.length; i += 2) (a0 = Math.min(a0, u[i])), (a1 = Math.max(a1, u[i])), (b0 = Math.min(b0, u[i + 1])), (b1 = Math.max(b1, u[i + 1]));
  const asp = (a1 - a0) / (b1 - b0);
  ok(sp.uv!.every((u) => u.every(Number.isFinite)) && asp > 0.25 && asp < 4, `sphere opens flat (box ${(a1 - a0).toFixed(2)} × ${(b1 - b0).toFixed(2)})`);
  const c = cube(1);
  ok(uvOverlap(c) > 0.99, `the primitive cube's faces all sit on one square (${uvOverlap(c).toFixed(2)})`);
  const n = smartProject(c);
  ok(n === 6, `cube: ${n} islands (6)`);
  ok(uvOverlap(c) < 0.02, `smart projection keeps them apart (${uvOverlap(c).toFixed(3)})`);
  // islands may not overlap: their boxes are apart
  const boxes = c.uv!.map((u) => [Math.min(u[0], u[2], u[4], u[6]), Math.min(u[1], u[3], u[5], u[7]), Math.max(u[0], u[2], u[4], u[6]), Math.max(u[1], u[3], u[5], u[7])]);
  for (let i = 0; i < 6; i++)
    for (let j = i + 1; j < 6; j++) {
      const A = boxes[i], B = boxes[j];
      ok(A[2] <= B[0] + 1e-6 || B[2] <= A[0] + 1e-6 || A[3] <= B[1] + 1e-6 || B[3] <= A[1] + 1e-6, `cube islands ${i} and ${j} overlap`);
    }
});

test("3D: remesh keeps the UVs, so a painted picture stays where it was", () => {
  const c = cube(1);
  smartProject(c);
  const boxes = c.uv!.map((u) => [Math.min(u[0], u[2], u[4], u[6]), Math.min(u[1], u[3], u[5], u[7]), Math.max(u[0], u[2], u[4], u[6]), Math.max(u[1], u[3], u[5], u[7])]);
  const r = remesh(c, 0.1, 2);
  ok(!!r.uv && r.uv.length === r.f.length, `remeshed polygons have UVs (${r.uv?.length} of ${r.f.length})`);
  // every polygon lies on one island of the old layout (none stretches across a seam)
  const tol = 0.02;
  const inBox = (u: number[], b: number[]) => u.every((x, i) => (i % 2 ? x >= b[1] - tol && x <= b[3] + tol : x >= b[0] - tol && x <= b[2] + tol));
  const good = r.uv!.filter((u) => boxes.some((b) => inBox(u, b))).length;
  ok(good / r.f.length > 0.97, `polygons on one island: ${good} of ${r.f.length}`);
  // a point in the middle of the top keeps the UV it had: the old top's island middle
  const top = c.f.findIndex((f) => f.every((v) => c.v[v * 3 + 1] > 0.49));
  const tb = boxes[top];
  const mid = [(tb[0] + tb[2]) / 2, (tb[1] + tb[3]) / 2];
  let best = -1, bd = 9;
  r.f.forEach((f, fi) => {
    const d = f.reduce((s, v) => s + Math.hypot(r.v[v * 3], r.v[v * 3 + 1] - 0.5, r.v[v * 3 + 2]), 0) / f.length;
    if (d < bd) (bd = d), (best = fi);
  });
  const u = r.uv![best];
  const um = [u.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b) / (u.length / 2), u.filter((_, i) => i % 2).reduce((a, b) => a + b) / (u.length / 2)];
  ok(Math.hypot(um[0] - mid[0], um[1] - mid[1]) < 0.03, `top middle at ${um.map((x) => x.toFixed(3))} (was ${mid.map((x) => x.toFixed(3))})`);
});

test("3D tracking: points are followed through a moving picture to a fraction of a pixel", () => {
  // a textured picture, then the same moved by (3.4, -2.7) pixels
  const w = 320, hh = 240;
  const tex = (x: number, y: number) => 0.5 + 0.25 * Math.sin(x * 0.21 + Math.cos(y * 0.13) * 2) * Math.cos(y * 0.17 - x * 0.05) + 0.2 * Math.sin((x * x + y * y) * 0.0013);
  const mk = (dx: number, dy: number) => {
    const d = new Float32Array(w * hh);
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) d[y * w + x] = tex(x - dx, y - dy);
    return pyramid({ w, h: hh, d }, 4);
  };
  const a = mk(0, 0), b = mk(3.4, -2.7);
  const pts = corners(a[0], 40, 12);
  ok(pts.length >= 20, `${pts.length} corners found`);
  const res = lkTrack(a, b, pts);
  const got = res.filter((q): q is [number, number] => !!q);
  ok(got.length >= pts.length * 0.8, `${got.length} of ${pts.length} followed`);
  const errs = res.flatMap((q, i) => (q ? [Math.hypot(q[0] - pts[i][0] - 3.4, q[1] - pts[i][1] + 2.7)] : []));
  const mean = errs.reduce((s, e) => s + e, 0) / errs.length;
  ok(mean < 0.08, `mean error ${mean.toFixed(3)} px`);
});

/** A camera path and scene points seen through it, as a tracker would give them (with a little noise). */
function syntheticShot(opts: { tripod: boolean; frames: number; focal: number; noise: number }) {
  const w = 1280, hh = 720;
  const rand = (() => {
    let s = 12345;
    return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
  })();
  // points: a floor and some boxes ahead (vision axes: y down, z ahead)
  const P: number[][] = [];
  for (let i = 0; i < 120; i++) P.push([(rand() - 0.5) * 8, 1.5, 3 + rand() * 8]);
  for (let i = 0; i < 80; i++) P.push([(rand() - 0.5) * 6, 1.5 - rand() * 2, 4 + rand() * 6]);
  const cams: { R: number[]; t: number[] }[] = [];
  for (let f = 0; f < opts.frames; f++) {
    const k = f / (opts.frames - 1);
    const yaw = (k - 0.5) * 0.5, pitch = 0.08 * Math.sin(k * 3);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    // camera-to-world turn, then world-to-camera R = its transpose
    const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy], Rx = [1, 0, 0, 0, cp, -sp, 0, sp, cp];
    const C = opts.tripod ? [0, 0, 0] : [-1.5 + 3 * k, -0.2 * Math.sin(k * 2), 0.6 * k];
    const cw = mul3(Ry, Rx);
    const R = tr3(cw);
    const t = mv3(R, C).map((v) => -v);
    cams.push({ R, t });
  }
  const tracks: TrackIn[] = P.map(() => ({ at: new Map() }));
  P.forEach((X, i) => {
    cams.forEach((c, f) => {
      const q = mv3(c.R, X).map((v, k) => v + c.t[k]);
      if (q[2] <= 0.1) return;
      const x = (q[0] / q[2]) * opts.focal + w / 2 + (rand() - 0.5) * 2 * opts.noise, y = (q[1] / q[2]) * opts.focal + hh / 2 + (rand() - 0.5) * 2 * opts.noise;
      if (x < 0 || y < 0 || x > w || y > hh) return;
      tracks[i].at.set(f, [x, y]);
    });
  });
  return { w, hh, cams, tracks };
}

/** How far apart two camera paths are, whatever their place, turn and scale: their pairwise distances compared. */
function pathMismatch(a: number[][], b: number[][]): number {
  const dist = (p: number[][]) => p.flatMap((x, i) => p.slice(i + 1).map((y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])));
  const da = dist(a), db = dist(b);
  const sa = Math.max(...da), sb = Math.max(...db);
  return Math.sqrt(da.reduce((s, d, i) => s + (d / sa - db[i] / sb) ** 2, 0) / da.length);
}

test("3D tracking: a moving camera is solved from followed points (lens known and unknown)", async () => {
  const shot = syntheticShot({ tripod: false, frames: 60, focal: 1100, noise: 0.3 });
  for (const focal of [1100, 0]) {
    const sol = await solveCamera(shot.tracks, shot.w, shot.hh, focal, false);
    ok(!!sol, `solved (focal ${focal || "unknown"})`);
    if (!sol) continue;
    ok(sol.cams.size === 60, `every frame placed (${sol.cams.size})`);
    ok(sol.err < 0.8, `reprojection error ${sol.err.toFixed(3)} px`);
    if (!focal) ok(Math.abs(sol.focal - 1100) / 1100 < 0.05, `focal found: ${sol.focal.toFixed(0)} (1100)`);
    const frames = [...sol.cams.keys()].sort((a, b) => a - b);
    const mis = pathMismatch(frames.map((f) => camCenter(sol.cams.get(f)!)), frames.map((f) => camCenter(shot.cams[f])));
    ok(mis < 0.03, `camera path matches (mismatch ${mis.toFixed(4)})`);
    // placed in the scene: the floor (y = 1.5 in the shot, below the camera) becomes y = 0
    const T = autoOrient(sol);
    const floor = sol.pts.slice(0, 120).filter((p): p is number[] => !!p).map((p) => placePoint(p, T)[1]);
    const meanY = floor.reduce((a, b) => a + Math.abs(b), 0) / floor.length;
    ok(meanY < 0.03, `floor points at y≈0 (mean |y| ${meanY.toFixed(4)})`);
    const c0 = placeCamera(sol.cams.get(frames[0])!, T).pos;
    ok(Math.abs(c0[1] - 1.6) < 0.05, `first camera 1.6 above the floor (${c0[1].toFixed(3)})`);
  }
});

test("3D tracking: a camera on a tripod (turning only) is solved from directions", async () => {
  const shot = syntheticShot({ tripod: true, frames: 50, focal: 900, noise: 0.3 });
  const sol = await solveCamera(shot.tracks, shot.w, shot.hh, 900, true);
  ok(!!sol && sol.cams.size === 50, `every frame placed (${sol?.cams.size})`);
  if (!sol) return;
  ok(sol.err < 0.6, `error ${sol.err.toFixed(3)} px`);
  // the turn between the first and last frame matches
  const rel = (P: { R: number[] }, Q: { R: number[] }) => mul3(Q.R, tr3(P.R));
  const a = rel(sol.cams.get(0)!, sol.cams.get(49)!), b = rel(shot.cams[0], shot.cams[49]);
  const diff = Math.acos(Math.min(1, (mul3(a, tr3(b)).reduce((s, v, i) => s + (i % 4 === 0 ? v : 0), 0) - 1) / 2));
  ok(diff < 0.004, `turn matches to ${(diff * 180 / Math.PI).toFixed(3)}°`);
});

test("3D tracking: a rendered shot is followed and its camera solved (tracker and solver together)", async () => {
  const w = 640, hh = 360, frames = 36;
  const gl = new THREE3.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  gl.setSize(w, hh, false);
  const sc = new THREE3.Scene();
  sc.background = new THREE3.Color(0x808080);
  // a speckled texture: plenty of corners
  const tc = document.createElement("canvas");
  tc.width = tc.height = 512;
  const tg = tc.getContext("2d")!;
  let seed = 99;
  const r = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  tg.fillStyle = "#777";
  tg.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 900; i++) {
    const v = Math.floor(r() * 255);
    tg.fillStyle = `rgb(${v},${Math.floor(r() * 255)},${255 - v})`;
    tg.fillRect(r() * 512, r() * 512, 4 + r() * 14, 4 + r() * 14);
  }
  const tex = new THREE3.CanvasTexture(tc);
  tex.wrapS = tex.wrapT = THREE3.RepeatWrapping;
  tex.repeat.set(3, 3);
  const mat = new THREE3.MeshBasicMaterial({ map: tex });
  const floor = new THREE3.Mesh(new THREE3.PlaneGeometry(14, 14), mat);
  floor.rotation.x = -Math.PI / 2;
  sc.add(floor);
  for (const [x, z, s] of [[-1.5, -2, 1], [1.2, -3, 1.4], [0, -5, 2], [2.5, -1, 0.8]]) {
    const b = new THREE3.Mesh(new THREE3.BoxGeometry(s, s, s), mat);
    b.position.set(x, s / 2, z);
    sc.add(b);
  }
  const fov = 50;
  const cam = new THREE3.PerspectiveCamera(fov, w / hh, 0.05, 100);
  const truth: number[][] = [];
  const frame = (f: number) => {
    const k = f / (frames - 1);
    cam.position.set(-1 + 2 * k, 1.6 + 0.1 * Math.sin(k * 3), 3 - 0.8 * k);
    cam.lookAt(0.3 * k, 0.4, -3);
    gl.render(sc, cam);
    truth[f] = cam.position.toArray();
    const c = document.createElement("canvas");
    c.width = w;
    c.height = hh;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(gl.domElement, 0, 0);
    return pyramid(grayOf(g.getImageData(0, 0, w, hh).data, w, hh), 4);
  };
  // follow: corners on the first frame, refilled when they run low
  const tracks: TrackIn[] = [];
  let prev = frame(0);
  let active: { t: TrackIn; p: [number, number] }[] = corners(prev[0], 150, 12).map((p) => {
    const t = { at: new Map([[0, p]]) } as TrackIn;
    tracks.push(t);
    return { t, p };
  });
  for (let f = 1; f < frames; f++) {
    const next = frame(f);
    const res = lkTrack(prev, next, active.map((a) => a.p));
    active = active.flatMap((a, i) => (res[i] ? [(a.t.at.set(f, res[i]!), { t: a.t, p: res[i]! })] : []));
    if (active.length < 100)
      for (const p of corners(next[0], 150 - active.length, 12, active.map((a) => a.p))) {
        const t = { at: new Map([[f, p]]) } as TrackIn;
        tracks.push(t);
        active.push({ t, p });
      }
    prev = next;
  }
  gl.dispose();
  const focal = hh / 2 / Math.tan((fov * Math.PI) / 360);
  const use = tracks.filter((t) => t.at.size >= 5);
  ok(use.length > 60, `${use.length} points followed over 5+ frames`);
  const sol = await solveCamera(use, w, hh, focal, false);
  ok(!!sol, "solved");
  if (!sol) return;
  ok(sol.cams.size >= frames - 1, `frames placed: ${sol.cams.size} of ${frames}`);
  ok(sol.err < 1, `reprojection error ${sol.err.toFixed(3)} px`);
  const fr = [...sol.cams.keys()].sort((a, b) => a - b);
  // three.js camera centres vs solved ones (vision space): compared by their pairwise distances
  const mis = pathMismatch(fr.map((f) => camCenter(sol.cams.get(f)!)), fr.map((f) => truth[f]));
  ok(mis < 0.03, `camera path matches (mismatch ${mis.toFixed(4)})`);
});

test("3D titles: a stone title's letters fall into place, and the render shows them with their caught shadow", async () => {
  const bytes = await (await fetch("/node_modules/three/examples/fonts/ttf/kenpixel.ttf")).arrayBuffer();
  registerFont("NvTestPixel", bytes);
  const s = await titleScene({ text: "AB C", look: "stone", font: "NvTestPixel", dur: 2, letters: true, w: 320, h: 180, fps: 24 });
  const letters = s.objs.filter((o) => o.text);
  ok(letters.length === 3, `three letters (${letters.length})`);
  ok(letters.every((o) => (o.mesh?.f.length ?? 0) > 0), "each letter has a mesh");
  ok(letters[0].pos[0] < letters[1].pos[0] && letters[1].pos[0] < letters[2].pos[0], "laid out left to right");
  ok(s.objs.some((o) => o.catcher), "a shadow-catching floor");
  applyFrame(s, 1);
  ok(letters.every((o) => o.pos[1] > 2), "the letters start up in the air");
  applyFrame(s, s.end);
  ok(letters.every((o) => Math.abs(o.pos[1]) < 1e-3), `and end on the floor (${letters.map((o) => o.pos[1].toFixed(3))})`);
  s.frame = s.end;
  const r = await renderStill(s, { cancel: false });
  const px = r.image.getContext("2d")!.getImageData(0, 0, 320, 180).data;
  let solid = 0, shadow = 0;
  for (let i = 3; i < px.length; i += 4) {
    if (px[i] > 250) solid++;
    else if (px[i] > 20 && px[i - 1] < 60 && px[i - 2] < 60 && px[i - 3] < 60) shadow++;
  }
  ok(solid > 500, `letters drawn (${solid} px)`);
  ok(shadow > 100, `their shadow caught on the see-through floor (${shadow} px)`);
  // path tracing cannot catch shadows itself: the fast renderer's go under its picture
  s.render.engine = "path";
  s.render.samples = 2;
  const r2 = await renderStill(s, { cancel: false });
  const p2 = r2.image.getContext("2d")!.getImageData(0, 0, 320, 180).data;
  let solid2 = 0, shadow2 = 0;
  for (let i = 3; i < p2.length; i += 4) {
    if (p2[i] > 250) solid2++;
    else if (p2[i] > 20 && p2[i - 1] < 60 && p2[i - 2] < 60 && p2[i - 3] < 60) shadow2++;
  }
  ok(solid2 > 500 && shadow2 > 100, `path traced: letters ${solid2} px, shadow ${shadow2} px`);
});

test("3D: bones bend the mesh by their weights, and a pose set from its own frame stays", () => {
  const arm = armatureObj("Arm", "B1");
  const b1 = arm.arm!.bones[0];
  arm.arm!.bones.push({ id: "b2", name: "B2", parent: b1.id, head: [0, 1, 0], tail: [0, 2, 0], roll: 0, connect: true, deform: true });
  const mesh = meshObj("M", { v: [0, 1.5, 0, 0, 0.5, 0], f: [], w: { b2: [1, 0], [b1.id]: [0, 1] } });
  mesh.skin = arm.id;
  const s = { objs: [arm, mesh], tracks: [] } as unknown as Scene3;
  arm.pose = { b2: { pos: [0, 0, 0], rot: [0, 0, 90], scl: [1, 1, 1] } };
  const d = deform(s, mesh, mesh.mesh!)!;
  ok(Math.abs(d.v[0] + 0.5) < 1e-6 && Math.abs(d.v[1] - 1) < 1e-6, `turned bone moves its vertex to (-0.5, 1): (${d.v[0].toFixed(3)}, ${d.v[1].toFixed(3)})`);
  ok(Math.abs(d.v[3]) < 1e-6 && Math.abs(d.v[4] - 0.5) < 1e-6, "the other bone's vertex stays");
  const pm = poseMatrices(arm);
  setPoseFrom(arm, "b2", pm.get("b2")!.clone());
  ok(Math.abs(arm.pose!.b2.rot[2] - 90) < 1e-6, `pose round trip keeps 90° (${arm.pose!.b2.rot[2]})`);
  // automatic weights on a column along both bones: they add up to 1 and follow the nearer bone
  const col = meshObj("C", cylinder(0.2, 2, 8));
  col.pos = [0, 1, 0];
  const s2 = { objs: [arm, col], tracks: [] } as unknown as Scene3;
  const w = autoWeights(s2, col, arm);
  for (let i = 0; i < vcount(col.mesh!); i++) {
    const sum = (w[b1.id]?.[i] ?? 0) + (w.b2?.[i] ?? 0);
    ok(Math.abs(sum - 1) < 0.01, `weights of vertex ${i} add up to ${sum.toFixed(3)}`);
    const y = col.mesh!.v[i * 3 + 1] + 1;
    if (y > 1.9) ok((w.b2?.[i] ?? 0) > 0.8, `top vertex follows the upper bone (${w.b2?.[i]})`);
    if (y < 0.1) ok((w[b1.id]?.[i] ?? 0) > 0.8, "bottom vertex follows the lower bone");
  }
});

// ------------------------------------------------------------ stage 4: shape keys, constraints, rig export

const near3 = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= tol;

test("3D: shape keys mix by value, and editing one swaps it in and back", () => {
  const o = meshObj("K", cube(1));
  const n = vcount(o.mesh!);
  const id = addShape(o, "Up", false);
  for (let i = 0; i < n; i++) o.mesh!.sk![id][i * 3 + 1] = 1;
  o.shapes![0].value = 0.25;
  const mix = mixShapes(o)!;
  ok(Math.abs(mix.v[1] - (o.mesh!.v[1] + 0.25)) < 1e-9, "a quarter of the key is mixed in");
  o.shapes![0].mute = true;
  ok(mixShapes(o) === null, "a muted key changes nothing");
  o.shapes![0].mute = false;
  const basis = o.mesh!.v.slice();
  o.shapeActive = id;
  beginShapeEdit(o);
  ok(Math.abs(o.mesh!.v[1] - (basis[1] + 1)) < 1e-9, "editing shows the whole key");
  o.mesh!.v[0] += 0.5;
  endShapeEdit(o);
  ok(o.mesh!.v.every((x, i) => Math.abs(x - basis[i]) < 1e-9), "the basis comes back");
  ok(Math.abs(o.mesh!.sk![id][0] - 0.5) < 1e-9 && Math.abs(o.mesh!.sk![id][1] - 1) < 1e-9, "the edit went into the key");
});

test("3D: constraints: track to, copy location by half, child of keeps its place and follows", () => {
  const tg = emptyObj("T");
  tg.pos = [3, 0, 0];
  const o = emptyObj("O");
  const s = { objs: [tg, o], tracks: [] } as unknown as Scene3;
  o.cons = [{ id: "c1", type: "track", target: tg.id, axis: "-z", mix: 1, on: true }];
  const z = new THREE3.Vector3().setFromMatrixColumn(objWorld(s, o), 2).normalize();
  ok(near3(z.toArray(), [-1, 0, 0], 1e-6), `-Z looks at the target (${z.toArray().map((x) => x.toFixed(3))})`);
  tg.pos = [2, 4, 6];
  o.cons = [{ id: "c2", type: "copyLoc", target: tg.id, axes: [true, true, true], mix: 0.5, on: true }];
  const p = new THREE3.Vector3().setFromMatrixPosition(objWorld(s, o));
  ok(near3(p.toArray(), [1, 2, 3], 1e-9), "half way to the target");
  o.pos = [1, 0, 0];
  tg.pos = [0, 2, 0];
  tg.rot = [0, 0, 30];
  const c: Con = { id: "c3", type: "childOf", target: tg.id, inv: [], mix: 1, on: true };
  o.cons = [c];
  childOfInverse(s, c);
  const p0 = new THREE3.Vector3().setFromMatrixPosition(objWorld(s, o));
  ok(near3(p0.toArray(), [1, 0, 0], 1e-9), "set where it was");
  tg.pos = [1, 2, 0];
  const p1 = new THREE3.Vector3().setFromMatrixPosition(objWorld(s, o));
  ok(near3(p1.toArray(), [2, 0, 0], 1e-9), `moves with the target (${p1.toArray()})`);
});

test("3D: inverse kinematics bends a two-bone chain so its tip reaches the target", () => {
  const arm = armatureObj("Arm", "Up");
  const b1 = arm.arm!.bones[0];
  arm.arm!.bones.push({ id: "b2", name: "Lo", parent: b1.id, head: [0, 1, 0], tail: [0, 2, 0], roll: 0, connect: true, deform: true });
  const tg = emptyObj("Goal");
  tg.pos = [0.8, 1.2, 0.3];
  const s = { objs: [arm, tg], tracks: [] } as unknown as Scene3;
  arm.bcons = { b2: [{ id: "ik", type: "ik", target: tg.id, chain: 2, poleAngle: 0, mix: 1, on: true }] };
  const m = poseMatrices(arm, false, s).get("b2")!;
  const tip = new THREE3.Vector3(0, 1, 0).applyMatrix4(m);
  ok(tip.distanceTo(new THREE3.Vector3(0.8, 1.2, 0.3)) < 1e-3, `the tip is on the target (${tip.toArray().map((x) => x.toFixed(4))})`);
  const root = new THREE3.Vector3().setFromMatrixPosition(poseMatrices(arm, false, s).get(b1.id)!);
  ok(root.length() < 1e-6, "the chain's root stays put");
});

/** A rigged column: two bones, automatic weights, a shape key, and keys on the bend and the key over 10 frames. */
function riggedScene() {
  const s = newScene("Rig", { cube: "Cube", light: "Light", camera: "Camera" });
  const arm = armatureObj("Arm", "B1");
  const b1 = arm.arm!.bones[0];
  arm.arm!.bones.push({ id: "b2", name: "B2", parent: b1.id, head: [0, 1, 0], tail: [0, 2, 0], roll: 0, connect: true, deform: true });
  arm.pos = [0.5, 0, 0.3];
  arm.rot = [0, 30, 0];
  const col = meshObj("Column", catmullClark(cylinder(0.2, 2, 8)));
  col.pos = [0.5, 1, 0.3];
  col.rot = [0, 30, 0];
  s.objs = [arm, col];
  col.mesh!.w = autoWeights(s, col, arm);
  col.skin = arm.id;
  const id = addShape(col, "Bulge", false);
  const n = vcount(col.mesh!);
  for (let i = 0; i < n; i++) {
    col.mesh!.sk![id][i * 3] = col.mesh!.v[i * 3] * 0.5;
    col.mesh!.sk![id][i * 3 + 2] = col.mesh!.v[i * 3 + 2] * 0.5;
  }
  const bend: Track = { obj: arm.id, prop: "pose.b2.rot", keys: [] };
  setKey(bend, 1, [0, 0, 0], "linear");
  setKey(bend, 11, [0, 0, 70], "linear");
  const sk: Track = { obj: col.id, prop: `shape.${id}`, keys: [] };
  setKey(sk, 1, [0], "linear");
  setKey(sk, 11, [1], "linear");
  s.tracks = [bend, sk];
  s.start = 1;
  s.end = 11;
  s.fps = 10;
  s.frame = 1;
  applyFrame(s, 1);
  return { s, arm, col };
}

/** Our own bent mesh at frame `f`, in world space. */
function expectedAt(s: Scene3, col: ReturnType<typeof riggedScene>["col"], f: number): THREE3.Vector3[] {
  applyFrame(s, f);
  const mixed = mixShapes(col) ?? col.mesh!;
  const d = deform(s, col, mixed) ?? mixed;
  const w = objWorld(s, col);
  const out = [];
  for (let i = 0; i < vcount(d); i++) out.push(new THREE3.Vector3(d.v[i * 3], d.v[i * 3 + 1], d.v[i * 3 + 2]).applyMatrix4(w));
  applyFrame(s, s.frame);
  return out;
}

/** Every corner of the loaded skinned mesh lands on one of our vertices, and every vertex has a corner on it. */
function sameShape(sm: THREE3.SkinnedMesh, want: THREE3.Vector3[], what: string) {
  const pos = sm.geometry.attributes.position;
  const got: THREE3.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) got.push(sm.getVertexPosition(i, new THREE3.Vector3()).applyMatrix4(sm.matrixWorld));
  const nearest = (p: THREE3.Vector3, set: THREE3.Vector3[]) => Math.min(...set.map((q) => q.distanceTo(p)));
  let worst = 0;
  for (const p of got) worst = Math.max(worst, nearest(p, want));
  for (const p of want) worst = Math.max(worst, nearest(p, got));
  below(worst, 2e-3, `${what}: farthest vertex off by`);
}

test("3D: a rig exported to GLB comes back with its bones, shape key and animation, bending the same", async () => {
  const { s, col } = riggedScene();
  const prep = prepareExport(s, null);
  ok(prep.clips.length === 1, "one clip");
  const glb = (await new GLTFExporter().parseAsync(prep.scene, { binary: true, animations: prep.clips })) as ArrayBuffer;
  const g = await new GLTFLoader().parseAsync(glb, "");
  let sm: THREE3.SkinnedMesh | null = null;
  g.scene.traverse((x) => (x as THREE3.SkinnedMesh).isSkinnedMesh && (sm = x as THREE3.SkinnedMesh));
  ok(sm, "a skinned mesh");
  const m = sm as THREE3.SkinnedMesh;
  ok(m.skeleton.bones.length === 3, `the root and two bones (${m.skeleton.bones.length})`);
  ok((m.geometry.morphAttributes.position?.length ?? 0) === 1, "the shape key as a morph target");
  ok(g.animations.length === 1, "the clip");
  const mixer = new THREE3.AnimationMixer(g.scene);
  // played once and held at the end (a looping clip at its very end is back at the start)
  mixer.clipAction(g.animations[0]).setLoop(THREE3.LoopOnce, 1).play().clampWhenFinished = true;
  for (const f of [1, 6, 11]) {
    mixer.setTime((f - 1) / 10);
    g.scene.updateMatrixWorld(true);
    sameShape(m, expectedAt(s, col, f), `frame ${f}`);
  }
});

test("3D: a rig exported to FBX reads back in three's loader with bones, blend shape and animation", () => {
  const { s, col } = riggedScene();
  const prep = prepareExport(s, null);
  const bytes = writeFbx(prep, s.name);
  const head = new TextDecoder().decode(bytes.subarray(0, 18));
  ok(head === "Kaydara FBX Binary", "binary FBX header");
  const root = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, "");
  let sm: THREE3.SkinnedMesh | null = null;
  root.traverse((x) => (x as THREE3.SkinnedMesh).isSkinnedMesh && (sm = x as THREE3.SkinnedMesh));
  ok(sm, "a skinned mesh");
  const m = sm as THREE3.SkinnedMesh;
  ok(m.skeleton.bones.length === 3, `the root and two bones (${m.skeleton.bones.length})`);
  ok((m.geometry.morphAttributes.position?.length ?? 0) === 1, "the blend shape");
  ok(root.animations.length === 1, `the take (${root.animations.length})`);
  const mixer = new THREE3.AnimationMixer(root);
  // played once and held at the end (a looping clip at its very end is back at the start)
  mixer.clipAction(root.animations[0]).setLoop(THREE3.LoopOnce, 1).play().clampWhenFinished = true;
  for (const f of [1, 6, 11]) {
    mixer.setTime((f - 1) / 10);
    root.updateMatrixWorld(true);
    sameShape(m, expectedAt(s, col, f), `frame ${f}`);
  }
});

// ------------------------------------------------------------ stage 4: cloth and soft bodies

function clothScene() {
  const s = newScene("Cloth", { cube: "Cube", light: "Light", camera: "Camera" });
  s.start = 1;
  s.end = 60;
  s.fps = 30;
  return s;
}

test("3D: cloth falls onto a box and drapes over it without going through or stretching", () => {
  const s = clothScene();
  const box = meshObj("Box", cube(0.5));
  box.collision = { bounce: 0, friction: 0.5, kill: false };
  const cl = meshObj("Cloth", grid(2, 16, 16));
  cl.pos = [0, 1, 0];
  cl.cloth = defaultCloth("cloth");
  s.objs = [box, cl];
  const m = clothAt(s, cl, 60)!;
  ok(m, "simulated");
  const th = cl.cloth.thick;
  let over = 0,
    hanging = 0,
    rim = 0;
  for (let i = 0; i < vcount(m); i++) {
    const x = m.v[i * 3],
      y = m.v[i * 3 + 1] + 1,
      z = m.v[i * 3 + 2];
    const inside = Math.abs(x) < 0.5 - 1e-3 && Math.abs(z) < 0.5 - 1e-3 && y < 0.5 && y > -0.5;
    ok(!inside, `vertex ${i} is inside the box (${x.toFixed(3)}, ${y.toFixed(3)}, ${z.toFixed(3)})`);
    if (Math.abs(x) < 0.4 && Math.abs(z) < 0.4) {
      ok(y > 0.5 && y < 0.5 + th * 3, `vertex ${i} lies on the top (${y.toFixed(4)})`);
      over++;
    }
    // the cloth's own rim (where it started)
    if (Math.abs(cl.mesh!.v[i * 3]) > 0.9 || Math.abs(cl.mesh!.v[i * 3 + 2]) > 0.9) (rim += y), hanging++;
  }
  ok(over > 20 && hanging > 50, `some on top (${over}) and some hanging (${hanging})`);
  below(rim / hanging, 0.25, "the rim hangs down over the sides: its mean height");
  let worst = 0;
  for (const [a, b] of meshEdges(cl.mesh!)) {
    const r = Math.hypot(...[0, 1, 2].map((q) => cl.mesh!.v[a * 3 + q] - cl.mesh!.v[b * 3 + q]));
    const d = Math.hypot(...[0, 1, 2].map((q) => m.v[a * 3 + q] - m.v[b * 3 + q]));
    worst = Math.max(worst, d / r - 1);
  }
  below(worst, 0.1, "edges stretched by (share)");
});

test("3D: pinned cloth corners stay with the object while the rest falls", () => {
  const s = clothScene();
  const cl = meshObj("Flag", grid(1, 8, 8));
  cl.rot = [90, 0, 0];
  cl.cloth = { ...defaultCloth("cloth"), pins: [0, 8] };
  s.objs = [cl];
  const m = clothAt(s, cl, 30)!;
  for (const p of [0, 8]) ok(near3(m.v.slice(p * 3, p * 3 + 3), cl.mesh!.v.slice(p * 3, p * 3 + 3), 1e-5), `pinned vertex ${p} stays`);
  // the free edge (the last row) went down: in the object's space that is -Z after the turn by 90° about X... measured in world
  const w = objWorld(s, cl);
  const free = new THREE3.Vector3(m.v[80 * 3], m.v[80 * 3 + 1], m.v[80 * 3 + 2]).applyMatrix4(w);
  const start = new THREE3.Vector3(cl.mesh!.v[80 * 3], cl.mesh!.v[80 * 3 + 1], cl.mesh!.v[80 * 3 + 2]).applyMatrix4(w);
  ok(free.y <= start.y + 1e-6, `the free corner does not rise (${start.y.toFixed(3)} → ${free.y.toFixed(3)})`);
  const top = new THREE3.Vector3(cl.mesh!.v[24], cl.mesh!.v[25], cl.mesh!.v[26]).applyMatrix4(w);
  const hangs = Math.hypot(free.x - top.x, free.z - top.z);
  below(hangs, 0.35, "the flag hangs down under its pins: sideways offset");
});

test("3D: a soft body cube lands on a plane, keeps most of its volume and stays above it", () => {
  const s = clothScene();
  const floor = meshObj("Floor", grid(6, 1, 1));
  floor.collision = { bounce: 0, friction: 0.8, kill: false };
  const sb = meshObj("Jelly", catmullClark(cube(0.5)));
  sb.pos = [0, 1.2, 0];
  sb.cloth = defaultCloth("soft");
  s.objs = [floor, sb];
  const m = clothAt(s, sb, 60)!;
  let minY = Infinity;
  for (let i = 0; i < vcount(m); i++) minY = Math.min(minY, m.v[i * 3 + 1] + 1.2);
  ok(minY > -1e-3, `nothing under the floor (${minY.toFixed(4)})`);
  below(minY, 0.1, "resting on the floor: lowest point");
  const vol = (mm: MeshData) => {
    let v = 0;
    for (const f of mm.f)
      for (let k = 1; k + 1 < f.length; k++) {
        const [a, b, c] = [f[0], f[k], f[k + 1]].map((i) => new THREE3.Vector3(mm.v[i * 3], mm.v[i * 3 + 1], mm.v[i * 3 + 2]));
        v += a.dot(b.clone().cross(c)) / 6;
      }
    return v;
  };
  const r = vol(m) / vol(sb.mesh!);
  ok(r > 0.8 && r < 1.2, `volume kept: ${r.toFixed(3)} of the start`);
});

// ------------------------------------------------------------ stage 4: texture painting

test("3D: texture painting paints what the camera sees and leaves the hidden side clean", async () => {
  // two squares, one behind the other: the front one on the left half of the picture, the back one on the right
  const m: MeshData = {
    v: [-1, -1, 0.5, 1, -1, 0.5, 1, 1, 0.5, -1, 1, 0.5, -1, -1, -0.5, 1, -1, -0.5, 1, 1, -0.5, -1, 1, -0.5],
    f: [
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ],
    uv: [
      [0, 0, 0.5, 0, 0.5, 1, 0, 1],
      [0.5, 0, 1, 0, 1, 1, 0.5, 1],
    ],
  };
  const o = meshObj("Board", m);
  o.mat = { ...defaultMat("#3366cc"), doubleSided: true };
  // moved off the origin: the projection has to follow the object's place
  o.pos = [0, 0, -1];
  const s = newScene("T", { cube: "c", light: "l", camera: "k" });
  s.objs = [o];
  const sc = new THREE3.Scene();
  const b = new Builder(sc);
  b.sync(s, { render: false, shading: "material" });
  const cv = document.createElement("canvas");
  cv.width = 200;
  cv.height = 200;
  const renderer = new THREE3.WebGLRenderer({ canvas: cv });
  renderer.setSize(200, 200, false);
  const cam = new THREE3.PerspectiveCamera(50, 1, 0.1, 100);
  cam.position.set(0, 0, 3);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  const view = { build: b, renderer, camera: cam, size: { w: 200, h: 200, left: 0, top: 0 }, draw: () => {} } as unknown as Viewport;
  const brush = { ...BRUSH_DEFAULT, size: 60, hardness: 100, opacity: 100, flow: 100, spacing: 5 };
  ok(texStrokeBegin(view, o, 100, 100, 1, { brush, color: "#ff0000", color2: "#ffffff" }, paintTarget(o.mat, "color", 256)!), "the stroke starts");
  const shown = b.items.get(o.id)!.real!.map as (THREE3.Texture & { isRenderTargetTexture?: boolean }) | null;
  ok(!!shown?.isRenderTargetTexture, "the model shows the picture being painted while the stroke goes on");
  texStrokeMove(104, 100, 1);
  texStrokeMove(108, 100, 1);
  const res = texStrokeEnd();
  if (res) takeStroke(o.mat, res.tg, res.c);
  const url = res ? o.mat.map : null;
  renderer.dispose();
  ok(url, "a picture came out");
  ok(o.mat.color === "#ffffff", "the material's colour went into the new picture");
  const img = new Image();
  img.src = url!;
  await img.decode();
  const pc = document.createElement("canvas");
  pc.width = img.width;
  pc.height = img.height;
  const g = pc.getContext("2d")!;
  g.drawImage(img, 0, 0);
  const at = (u: number, v: number) => Array.from(g.getImageData(Math.floor(u * pc.width), Math.floor((1 - v) * pc.height), 1, 1).data);
  // the screen's centre is the front square's centre: u 0.25, v 0.5
  const front = at(0.25, 0.5);
  ok(front[0] > 240 && front[1] < 15 && front[2] < 15, `painted red where seen (${front})`);
  const back = at(0.75, 0.5);
  ok(Math.abs(back[0] - 0x33) < 4 && Math.abs(back[1] - 0x66) < 4 && Math.abs(back[2] - 0xcc) < 4, `the hidden square keeps its colour (${back})`);
  const edge = at(0.02, 0.5);
  ok(Math.abs(edge[2] - 0xcc) < 4, `outside the brush the colour stays (${edge})`);
  // faces sharing their UVs (a cube's, mirrored halves): the hidden one must not paint the picture back
  o.mesh!.uv = [o.mesh!.uv![0], o.mesh!.uv![0]];
  o.mat.map = undefined;
  o.mat.color = "#3366cc";
  o.rev = (o.rev ?? 0) + 1;
  b.sync(s, { render: false, shading: "material" });
  const r2 = new THREE3.WebGLRenderer({ canvas: cv });
  const v2 = { ...view, renderer: r2 } as unknown as Viewport;
  ok(texStrokeBegin(v2, o, 100, 100, 1, { brush, color: "#00ff00", color2: "#ffffff" }, paintTarget(o.mat, "color", 256)!), "the second stroke starts");
  const res2 = texStrokeEnd();
  if (res2) takeStroke(o.mat, res2.tg, res2.c);
  const url2 = o.mat.map;
  r2.dispose();
  const img2 = new Image();
  img2.src = url2!;
  await img2.decode();
  g.drawImage(img2, 0, 0);
  const shared = at(0.25, 0.5);
  ok(shared[1] > 240 && shared[0] < 15, `painted through shared UVs (${shared})`);
});

test("3D: texture painting in the UV editor paints the picture where the pointer is on the layout", async () => {
  const o = meshObj("Plane", primitiveMesh("plane"));
  o.mat = defaultMat("#3366cc");
  const s = newScene("T", { cube: "c", light: "l", camera: "k" });
  s.objs = [o];
  const b = new Builder(new THREE3.Scene());
  b.sync(s, { render: false, shading: "material" });
  let draws = 0;
  const fr = new THREE3.WebGLRenderer({ canvas: document.createElement("canvas") });
  const view = { build: b, renderer: fr, draw: () => draws++ } as unknown as Viewport;
  // the editor: a 100-pixel square with UV (0, 0) at the bottom left
  const at = (x: number, y: number): [number, number] => [x / 100, 1 - y / 100];
  const brush = { ...BRUSH_DEFAULT, size: 10, hardness: 100, opacity: 100, flow: 100, spacing: 5 };
  ok(flatStrokeBegin(view, o, at, 25, 50, 1, { brush, color: "#ff0000", color2: "#ffffff" }, 1 / 100, () => {}, paintTarget(o.mat, "color", 200)!), "the stroke starts");
  flatStrokeMove(30, 50, 1);
  ok(!!(b.items.get(o.id)!.real!.map as { isRenderTargetTexture?: boolean } | null)?.isRenderTargetTexture && !!flatPicture(), "the model shows the picture as it is painted");
  const fres = flatStrokeEnd();
  if (fres) takeStroke(o.mat, fres.tg, fres.c);
  fr.dispose();
  const url = fres ? o.mat.map : null;
  ok(url && o.mat.color === "#ffffff", "a picture came out holding the old colour");
  const img = new Image();
  img.src = url!;
  await img.decode();
  const pc = document.createElement("canvas");
  pc.width = img.width;
  pc.height = img.height;
  const g = pc.getContext("2d")!;
  g.drawImage(img, 0, 0);
  const px = (u: number, v: number) => Array.from(g.getImageData(Math.floor(u * pc.width), Math.floor((1 - v) * pc.height), 1, 1).data);
  const hit = px(0.27, 0.5);
  ok(hit[0] > 240 && hit[1] < 15, `red under the stroke (${hit})`);
  const away = px(0.75, 0.5);
  ok(Math.abs(away[2] - 0xcc) < 4, `the rest keeps its colour (${away})`);
  // the brush keeps its size on screen: 10 px of a 100-px editor is a tenth of the picture
  const edge = px(0.25 - 0.08, 0.5);
  ok(Math.abs(edge[2] - 0xcc) < 4, `the brush is not wider than on screen (${edge})`);
});

// ------------------------------------------------------------ stage 4: render effects

/** A plain scene for the render tests: a camera on +Z looking at the origin, an unlit white cube, black world. */
function renderScene() {
  const s = newScene("R", { cube: "Cube", light: "Light", camera: "Camera" });
  const cube = s.objs[0];
  cube.mat = { ...defaultMat("#000000"), emissive: "#ffffff", emit: 1 };
  const cam = s.objs[2];
  cam.pos = [0, 0, 6];
  cam.rot = [0, 0, 0];
  s.objs = [cube, cam];
  s.world = { color: "#000000", strength: 0, showBg: false };
  s.render = { ...s.render, w: 96, h: 64, tone: "none", exposure: 0 };
  return { s, cube, cam };
}
const lum = (c: HTMLCanvasElement, x: number, y: number) => Array.from(c.getContext("2d")!.getImageData(x, y, 1, 1).data);

test("3D: render: depth of field strength follows the lens, motion blur samples the open shutter", () => {
  const s = newScene("R", { cube: "c", light: "l", camera: "k" });
  ok(shutterTimes(s, 10).length === 1, "no blur: the frame itself");
  s.render.mblur = true;
  s.render.shutter = 0.5;
  s.render.mbSteps = 4;
  const ts = shutterTimes(s, 10);
  ok(ts.length === 4 && Math.abs(ts[0] - 9.8125) < 1e-9 && Math.abs(ts[3] - 10.1875) < 1e-9, `four steps across 9.75…10.25 (${ts})`);
  const wide = apertureFor(40, 1.4, 5),
    narrow = apertureFor(40, 16, 5);
  ok(wide > narrow * 10, `a wide aperture blurs more (${wide.toExponential(2)} vs ${narrow.toExponential(2)})`);
  ok(apertureFor(20, 2.8, 5) > apertureFor(60, 2.8, 5), "a long lens blurs more than a wide one");
});

test("3D: render: motion blur smears a moving cube, fog hides a far one, passes give depth and normals", async () => {
  const { s, cube } = renderScene();
  const tr: Track = { obj: cube.id, prop: "pos", keys: [] };
  setKey(tr, 1, [-2, 0, 0], "linear");
  setKey(tr, 3, [2, 0, 0], "linear");
  s.tracks = [tr];
  s.frame = 2;
  const job = { cancel: false };
  const mid = (c: HTMLCanvasElement) => {
    let soft = 0;
    for (let x = 0; x < c.width; x++) {
      const v = lum(c, x, 32)[0];
      if (v > 25 && v < 230) soft++;
    }
    return soft;
  };
  const sharp = (await renderStill(s, job)).image;
  s.render.mblur = true;
  s.render.shutter = 1;
  s.render.mbSteps = 12;
  const blurred = (await renderStill(s, job)).image;
  const a = mid(sharp),
    b = mid(blurred);
  ok(b > a + 20, `the blurred cube has soft edges across the row (${a} → ${b} soft pixels)`);
  s.render.mblur = false;
  s.tracks = [];
  cube.pos = [0, 0, 0];
  s.world.fog = { on: true, color: "#ff0000", density: 0.6 };
  const fogged = (await renderStill(s, job)).image;
  const c = lum(fogged, 48, 32);
  ok(c[0] > 200 && c[1] < 40, `the cube is lost in red fog (${c})`);
  s.world.fog.on = false;
  // passes: a nearer second cube is brighter in depth; the face towards the camera points along +Z
  const near = meshObj("Near", primitiveMesh("cube"));
  near.scl = [0.3, 0.3, 0.3];
  near.pos = [-1.2, 0, 3];
  near.mat = cube.mat;
  s.objs.push(near);
  s.render.passes = { depth: true, normal: true, ao: true };
  const out = await renderStill(s, job);
  ok(out.passes.depth && out.passes.normal && out.passes.ao, "three passes");
  const dc = lum(out.passes.depth!, 48, 32)[0];
  let dn = 0;
  for (let x = 0; x < 30; x++) dn = Math.max(dn, lum(out.passes.depth!, x, 32)[0]);
  ok(dn > dc + 30, `the nearer cube is brighter in depth (${dn} vs ${dc})`);
  const n = lum(out.passes.normal!, 48, 32);
  ok(Math.abs(n[0] - n[1]) < 10 && n[2] > n[0] + 40, `the front face's normal is +Z (${n})`);
  const ao = out.passes.ao!.getContext("2d")!.getImageData(0, 0, 96, 64).data;
  let lit = 0;
  for (let i = 3; i < ao.length; i += 4) if (ao[i] > 0) lit++;
  ok(lit > 100, `ambient occlusion drew (${lit} pixels)`);
});

// ------------------------------------------------------------ stage 6: lens, planes, steadying, layers, baking

test("3D tracking: a barrel-distorted shot is solved and its distortion found (moving camera and tripod)", async () => {
  const K = -0.12;
  const bend = (shot: ReturnType<typeof syntheticShot>, f: number) => {
    const cx = shot.w / 2, cy = shot.hh / 2;
    for (const tr of shot.tracks)
      for (const [fr, p] of tr.at) {
        const d = distortN([(p[0] - cx) / f, (p[1] - cy) / f], K);
        tr.at.set(fr, [d[0] * f + cx, d[1] * f + cy]);
      }
  };
  const free = syntheticShot({ tripod: false, frames: 50, focal: 1100, noise: 0.25 });
  bend(free, 1100);
  const plain = await solveCamera(free.tracks, free.w, free.hh, 1100, false);
  const sol = await solveCamera(free.tracks, free.w, free.hh, 1100, false, undefined, { fitK1: true });
  ok(!!sol && !!plain, "solved");
  ok(Math.abs(sol.k1 - K) < 0.015, `distortion found: k1 ${sol.k1.toFixed(4)} (${K})`);
  ok(sol.err < 0.8, `error with the lens fitted ${sol.err.toFixed(3)} px`);
  ok(plain.err > sol.err * 1.5, `ignoring it leaves more error (${plain.err.toFixed(3)} vs ${sol.err.toFixed(3)} px)`);
  const pan = syntheticShot({ tripod: true, frames: 40, focal: 900, noise: 0.25 });
  bend(pan, 900);
  const ts = await solveCamera(pan.tracks, pan.w, pan.hh, 900, true, undefined, { fitK1: true });
  ok(!!ts && Math.abs(ts.k1 - K) < 0.03, `tripod: k1 ${ts?.k1.toFixed(4)} (${K})`);
  ok(!!ts && ts.err < 0.6, `tripod error ${ts?.err.toFixed(3)} px`);
  // the straightening goes back exactly
  const q: [number, number] = [0.41, -0.23];
  const back = undistortN(distortN(q, K), K);
  ok(Math.hypot(back[0] - q[0], back[1] - q[1]) < 1e-6, `undistort inverts distort (${back})`);
});

test("3D tracking: homographies are found (also among wrong matches) and a rectangle's place comes from its corners", () => {
  const H = [1.04, 0.06, 12, -0.03, 0.97, -7, 0.0004, -0.0002, 1];
  const rand = (() => {
    let s = 99;
    return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
  })();
  const a: [number, number][] = [], b: [number, number][] = [];
  for (let i = 0; i < 60; i++) {
    const p: [number, number] = [rand() * 400, rand() * 300];
    a.push(p);
    // a third of them wrong
    b.push(i % 3 === 2 ? [rand() * 400, rand() * 300] : applyH(H, p));
  }
  const exact = homography(a.filter((_, i) => i % 3 !== 2), b.filter((_, i) => i % 3 !== 2))!;
  const fit = robustHomography(a, b, 1)!;
  ok(!!exact && !!fit, "found");
  for (const G of [exact, fit.H]) {
    const e = Math.max(...[[0, 0], [400, 0], [400, 300], [0, 300]].map((p) => {
      const u = applyH(G, p as [number, number]), v = applyH(H, p as [number, number]);
      return Math.hypot(u[0] - v[0], u[1] - v[1]);
    }));
    ok(e < 1e-3, `corners map as the true one (${e.toExponential(2)} px)`);
  }
  ok(fit.inliers.filter(Boolean).length === 40, `the 40 right matches kept (${fit.inliers.filter(Boolean).length})`);
  const inv = invH(H)!;
  const r = applyH(inv, applyH(H, [123, 45]));
  ok(Math.hypot(r[0] - 123, r[1] - 45) < 1e-6, "inverse");
  // a 1 × 0.625 sign, turned and in front of the camera
  const cy = Math.cos(0.4), sy = Math.sin(0.4), cp = Math.cos(0.2), sp = Math.sin(0.2);
  const R = mul3([cy, 0, sy, 0, 1, 0, -sy, 0, cy], [1, 0, 0, 0, cp, -sp, 0, sp, cp]);
  const t = [0.3, -0.2, 3];
  const X = [R[0], R[3], R[6]], Y = [R[1], R[4], R[7]];
  const at = (u: number, v: number) => {
    const P = [0, 1, 2].map((k) => t[k] + X[k] * u + Y[k] * v);
    return [P[0] / P[2], P[1] / P[2]] as [number, number];
  };
  const quad = [at(-0.5, -0.3125), at(0.5, -0.3125), at(0.5, 0.3125), at(-0.5, 0.3125)];
  const pose = rectPose(quad)!;
  ok(!!pose, "placed");
  ok(Math.abs(pose.aspect - 1.6) < 1e-4, `shape found: ${pose.aspect.toFixed(5)} (1.6)`);
  const dR = Math.max(...pose.R.map((v, i) => Math.abs(v - R[i])));
  const dt = Math.max(...pose.t.map((v, i) => Math.abs(v - t[i])));
  ok(dR < 1e-4 && dt < 1e-4, `turn and place match (${dR.toExponential(2)}, ${dt.toExponential(2)})`);
});

test("3D tracking: a plane is followed from frame to frame by its homography", () => {
  const w = 320, hh = 240;
  const tex = (x: number, y: number) => 0.5 + 0.25 * Math.sin(x * 0.21 + Math.cos(y * 0.13) * 2) * Math.cos(y * 0.17 - x * 0.05) + 0.2 * Math.sin((x * x + y * y) * 0.0013);
  const H = [1.03, 0.02, 5, -0.015, 1.01, -3.5, 0.00008, 0.00005, 1];
  const Hi = invH(H)!;
  const mk = (M: number[] | null) => {
    const d = new Float32Array(w * hh);
    for (let y = 0; y < hh; y++)
      for (let x = 0; x < w; x++) {
        const p = M ? applyH(M, [x, y]) : [x, y];
        d[y * w + x] = tex(p[0], p[1]);
      }
    return pyramid({ w, h: hh, d }, 4);
  };
  const a = mk(null), b = mk(Hi);
  const q: [number, number][] = [[90, 60], [230, 70], [225, 180], [95, 170]];
  const res = followQuad(a, b, q);
  ok(!!res, "followed");
  const e = Math.max(...q.map((p, i) => {
    const want = applyH(H, p);
    return Math.hypot(res.quad[i][0] - want[0], res.quad[i][1] - want[1]);
  }));
  ok(e < 0.5, `corners within ${e.toFixed(3)} px (from ${res.n} points)`);
});

test("3D tracking: stabilising holds a shaky shot still or smooths it, and the zoom covers the edges", () => {
  const w = 640, hh = 360, F = 40;
  const rand = (() => {
    let s = 7;
    return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
  })();
  const pts: [number, number][] = Array.from({ length: 50 }, () => [60 + rand() * 520, 40 + rand() * 280]);
  // the camera drifts right and shakes (size and turn a little too); frame 0 is as it is
  const shake = (f: number): Sim2 => ({ s: 1 + 0.015 * Math.sin(f * 0.9), a: 0.01 * Math.sin(f * 1.3), tx: 2 * f + 4 * Math.sin(f * 2.1), ty: 3 * Math.sin(f * 1.7) });
  const frames = Array.from({ length: F }, (_, f) => f);
  const at = pts.map((p) => new Map(frames.map((f) => [f, simApply(shake(f), p)] as [number, [number, number]])));
  const fit = { turn: true, size: true };
  const held = stabilise(at, frames, { smooth: 0, ...fit });
  let worst = 0;
  for (const f of frames)
    for (const tr of at) {
      const p = simApply(held.get(f)!, tr.get(f)!), p0 = tr.get(0)!;
      worst = Math.max(worst, Math.hypot(p[0] - p0[0], p[1] - p0[1]));
    }
  ok(worst < 0.05, `held: every point stays where it was in the first frame (${worst.toFixed(4)} px)`);
  const smooth = stabilise(at, frames, { smooth: 4, ...fit });
  // the shake (second differences of a point's path) mostly gone, the drift kept
  const jerk = (path: [number, number][]) => path.slice(2).reduce((s, p, i) => s + Math.hypot(p[0] - 2 * path[i + 1][0] + path[i][0], p[1] - 2 * path[i + 1][1] + path[i][1]), 0);
  const raw = frames.map((f) => at[0].get(f)!), fixed = frames.map((f) => simApply(smooth.get(f)!, at[0].get(f)!));
  ok(jerk(fixed) < jerk(raw) * 0.25, `shake reduced: ${jerk(fixed).toFixed(1)} from ${jerk(raw).toFixed(1)}`);
  ok(fixed[F - 1][0] - fixed[0][0] > 40, `the drift is kept (${(fixed[F - 1][0] - fixed[0][0]).toFixed(1)} px)`);
  const z = coverZoom(smooth.values(), w, hh);
  ok(z > 1.005 && z < 1.5, `zoom to hide the edges: ${z.toFixed(3)}`);
  // checked: with that zoom no corner of the frame shows outside the picture
  for (const m of smooth.values()) {
    const inv = simInv(m);
    for (const [x, y] of [[0, 0], [w, 0], [w, hh], [0, hh]]) {
      const p = simApply(inv, [w / 2 + (x - w / 2) / z, hh / 2 + (y - hh / 2) / z]);
      ok(p[0] > -1 && p[1] > -1 && p[0] < w + 1 && p[1] < hh + 1, `corner inside (${p})`);
    }
  }
});

/** A picture of one colour as a data URL the texture code already knows. */
function picUrl(w: number, h: number, draw: string | ((g: CanvasRenderingContext2D) => void)): string {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  if (typeof draw === "string") {
    g.fillStyle = draw;
    g.fillRect(0, 0, w, h);
  } else draw(g);
  const u = c.toDataURL("image/png");
  primePic(u, c);
  return u;
}
const pixel = (src: string | CanvasImageSource, x: number, y: number) => {
  const p = (typeof src === "string" ? pic(src) : src) as HTMLCanvasElement;
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(p, 0, 0);
  return [...g.getImageData(x, y, 1, 1).data];
};

test("3D: texture layers put a channel together by their blends, and painted height becomes the normal map", () => {
  const md = defaultMat();
  md.color = "#ffffff";
  md.map = picUrl(16, 16, "#ff0000");
  const l = addLayer(md, "color")!;
  ok(!!l && md.layers!.length === 2, `the picture became the base layer (${md.layers?.length} layers)`);
  l.src = picUrl(16, 16, "#808080");
  l.blend = "multiply";
  ok(rebuild(md, "color"), "built");
  let p = pixel(md.map!, 8, 8);
  ok(Math.abs(p[0] - 128) < 3 && p[1] < 3 && p[2] < 3, `multiply: red × grey = dark red (${p})`);
  l.src = picUrl(16, 16, "#0000ff");
  l.blend = "source-over";
  l.opacity = 0.5;
  rebuild(md, "color");
  p = pixel(md.map!, 8, 8);
  ok(Math.abs(p[0] - 128) < 4 && Math.abs(p[2] - 128) < 4, `half of a blue layer over red (${p})`);
  l.show = false;
  rebuild(md, "color");
  p = pixel(md.map!, 8, 8);
  ok(p[0] > 250 && p[2] < 3, `a hidden layer leaves the base (${p})`);
  // height: a slope up to the right tilts the normals left
  md.bump = 40;
  const hl = addLayer(md, "height")!;
  hl.src = picUrl(32, 32, (g) => {
    const gr = g.createLinearGradient(0, 0, 32, 0);
    gr.addColorStop(0, "#000");
    gr.addColorStop(1, "#fff");
    g.fillStyle = gr;
    g.fillRect(0, 0, 32, 32);
  });
  ok(rebuild(md, "height") && !!md.normalMap, "normal map made");
  // the material's pictures are 16 px: the height layer is laid in at that size
  const n = pixel(md.normalMap!, 8, 8);
  ok(n[0] < 118 && Math.abs(n[1] - 128) < 3 && n[2] > 200, `tilted against the slope (${n})`);
  const flat = heightToNormal(pic(picUrl(8, 8, "#808080"))!, null, 1, 8, 8);
  const f = pixel(flat, 4, 4);
  ok(Math.abs(f[0] - 128) < 2 && Math.abs(f[1] - 128) < 2 && f[2] > 252, `flat height: straight up (${f})`);
});

test("3D: baking: occlusion is dark under a box and light in the open; normals come from a detailed surface", async () => {
  const r = new THREE3.WebGLRenderer({ canvas: document.createElement("canvas") });
  const floor = new THREE3.Mesh(new THREE3.PlaneGeometry(4, 4).rotateX(-Math.PI / 2));
  const box = new THREE3.Mesh(new THREE3.BoxGeometry(1, 1, 1).translate(0, 0.5, 0));
  const ao = await bakeAO(r, floor, [floor, box], 64, 96, { cancel: false });
  ok(!!ao, "occlusion baked");
  const under = pixel(ao, 32, 32)[0], near = pixel(ao, 32, 13)[0], open = pixel(ao, 3, 3)[0];
  ok(under < 40, `under the box: dark (${under})`);
  ok(open > 200, `far corner: light (${open})`);
  ok(near > under + 30 && near < open - 15, `beside the box: between (${near})`);
  // a flat card baked from one turned by 0.3 rad about its up axis: its normal tilts along u everywhere
  const low = new THREE3.Mesh(new THREE3.PlaneGeometry(2, 2));
  const high = new THREE3.Mesh(new THREE3.PlaneGeometry(2, 2).rotateY(0.3));
  const nm = await bakeNormals(low, [high], 64, { cancel: false }, 0.6);
  ok(!!nm, "normals baked");
  const want = [Math.sin(0.3), 0, Math.cos(0.3)].map((v) => v * 127.5 + 127.5);
  for (const [x, y] of [[16, 32], [48, 20], [40, 50]]) {
    const n = pixel(nm, x, y);
    ok(Math.abs(n[0] - want[0]) < 4 && Math.abs(n[1] - want[1]) < 4 && Math.abs(n[2] - want[2]) < 4, `normal at ${x},${y}: ${n.slice(0, 3)} (${want.map(Math.round)})`);
  }
  r.dispose();
});

test("3D: the PBR set gives base colour, roughness and metalness pictures with the material's values in", async () => {
  const md = defaultMat();
  md.color = "#ffffff";
  md.map = picUrl(8, 8, "#ff0000");
  md.roughMap = picUrl(8, 8, "#008000");
  md.rough = 0.5;
  md.metalMap = picUrl(8, 8, "#0000ff");
  md.metal = 1;
  const set = new Map(await pbrSet(md));
  ok(set.has("basecolor") && set.has("roughness") && set.has("metallic") && !set.has("normal"), `pictures: ${[...set.keys()]}`);
  const rgh = pixel(set.get("roughness")!, 4, 4), met = pixel(set.get("metallic")!, 4, 4), col = pixel(set.get("basecolor")!, 4, 4);
  ok(Math.abs(rgh[0] - 64) < 2 && rgh[0] === rgh[1], `roughness: green × 0.5 as grey (${rgh})`);
  ok(met[0] === 255 && met[1] === 255, `metalness: blue as grey (${met})`);
  ok(col[0] === 255 && col[1] === 0, `base colour (${col})`);
});

// ------------------------------------------------------------ alternatives: generators, NLA, drivers, retargeting, fluids, collections

test("3D generators: scatter keeps its distance and slope, on-vertices and along-path copies sit where they should", () => {
  const ground = primitiveMesh("grid");
  const spots = scatterSpots(ground, 300, 3, 0.12, 180);
  ok(spots.length > 40 && spots.length <= 300, `${spots.length} points strewn`);
  let close = Infinity;
  for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) close = Math.min(close, spots[i].p.distanceTo(spots[j].p));
  ok(close >= 0.12 - 1e-9, `no two closer than the distance (${close.toFixed(3)})`);
  const ball = primitiveMesh("uvsphere");
  const up = scatterSpots(ball, 400, 5, 0, 30);
  ok(up.length === 400 && up.every((p) => p.n.y >= Math.cos((30 * Math.PI) / 180) - 1e-6), `on a ball with a 30° slope limit: only its top (${up.length})`);
  // a scene: copies of a small cube over a plane, on its vertices, and along a path
  const s = newScene("gen", { cube: "Cube", light: "Light", camera: "Camera" });
  const src = s.objs.find((o) => o.mesh)!;
  src.scl = [0.1, 0.1, 0.1];
  const host = meshObj("Ground", primitiveMesh("plane"));
  host.mods = [{ type: "scatter", target: src.id, count: 50, seed: 2, spacing: 0, slope: 180, scale: [1, 1], spin: 0, tilt: 0, align: true, keep: true, on: true }];
  s.objs.push(host);
  const g = instancesOf(s, host, false);
  ok(g.length === 1 && g[0].n === 50 && g[0].src === src, `50 copies of the cube (${g[0]?.n})`);
  const b = bounds(host.mesh!)!;
  const m = new THREE3.Matrix4();
  let inside = true;
  for (let i = 0; i < g[0].n; i++) {
    m.fromArray(g[0].m, i * 16);
    const p = new THREE3.Vector3().setFromMatrixPosition(m);
    const sc = new THREE3.Vector3().setFromMatrixScale(m);
    if (p.x < b.min[0] - 1e-6 || p.x > b.max[0] + 1e-6 || p.z < b.min[2] - 1e-6 || p.z > b.max[2] + 1e-6 || Math.abs(p.y) > 1e-6 || Math.abs(sc.x - 0.1) > 1e-6) inside = false;
  }
  ok(inside, "every copy on the plane, at the cube's own size");
  host.mods = [{ type: "onVerts", target: src.id, seed: 1, scale: [1, 1], spin: 0, align: true, keep: false, on: true }];
  host.rev = 99;
  ok(instancesOf(s, host, false)[0].n === vcount(host.mesh!), "a copy on each vertex");
  const path = meshObj("Path", { v: [-2, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 2, 0, 0], f: [], e: [[0, 1], [1, 2], [2, 3], [3, 4]] });
  path.path = true;
  path.mods = [{ type: "pathArray", target: src.id, count: 5, spacing: 0, axis: 0, align: true, scale: 1, on: true }];
  s.objs.push(path);
  const pg = instancesOf(s, path, false)[0];
  const xs: number[] = [];
  for (let i = 0; i < pg.n; i++) {
    m.fromArray(pg.m, i * 16);
    xs.push(new THREE3.Vector3().setFromMatrixPosition(m).x);
    const xAxis = new THREE3.Vector3().setFromMatrixColumn(m, 0).normalize();
    ok(xAxis.x > 0.999, `copy ${i} turned along the path (${xAxis.toArray().map((v) => v.toFixed(3))})`);
  }
  ok(xs.every((x, i) => Math.abs(x - (i - 2)) < 0.02), `evenly along it: ${xs.map((x) => x.toFixed(2))}`);
  // the render gets plain merged meshes, with the source's triangles in each copy
  const sc = new THREE3.Scene();
  const bld = new Builder(sc);
  bld.sync(s, { render: true, shading: "material" });
  let copies: THREE3.Mesh | null = null;
  sc.traverse((o) => o.name === "Path_Cube_copies" && (copies = o as THREE3.Mesh));
  const tri = triangulate(src.mesh!, 0).pos.length / 3;
  ok(!!copies && (copies as THREE3.Mesh).geometry.attributes.position.count === tri * 5, "merged into one mesh in the render");
  ok(!(copies as unknown as THREE3.InstancedMesh)?.isInstancedMesh, "not instanced there (the path tracer takes plain meshes)");
  // a collection as the source: each of its objects in turn
  const cone = meshObj("Cone", primitiveMesh("cone"));
  s.objs.push(cone);
  const coll = newCollection(s, "Rocks", [src, cone]);
  host.mods = [{ type: "scatter", target: `coll:${coll.id}`, count: 60, seed: 4, spacing: 0, slope: 180, scale: [1, 1], spin: 0, tilt: 0, align: true, keep: true, on: true }];
  host.rev = 100;
  const both = instancesOf(s, host, false);
  ok(both.length === 2 && both[0].n + both[1].n === 60, `a collection's objects shared out: ${both.map((x) => `${x.src.name} ${x.n}`)}`);
});

test("3D NLA: strips repeat, stretch, hold, fade and mix; push down and back to keys keep the motion", () => {
  const s = newScene("nla", { cube: "Cube", light: "Light", camera: "Camera" });
  const o = s.objs.find((x) => x.mesh)!;
  s.tracks.push({ obj: o.id, prop: "pos", keys: [{ f: 0, v: [0, 0, 0], e: "linear" }, { f: 10, v: [10, 0, 0], e: "linear" }] });
  const st = pushDown(s, o, "Walk", () => `id${Math.random()}`)!;
  ok(!!st && !s.tracks.some((t) => t.obj === o.id) && s.actions!.length === 1, "keys moved into an action, played by a strip");
  st.start = 20;
  st.scale = 2;
  st.repeat = 2;
  const x = (f: number) => (applyFrame(s, f), o.pos[0]);
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  ok(near(x(20), 0) && near(x(30), 5) && near(x(50), 5) && near(x(60), 10), `twice, half as fast: ${[20, 30, 50, 60].map(x)}`);
  ok(near(x(5), 0) && near(x(80), 10), "its ends held before and after");
  st.hold = false;
  o.pos = [99, 0, 0];
  ok(near(x(5), 99), "not held: the object keeps its own place outside it");
  st.hold = true;
  st.influence = 0.5;
  o.pos = [0, 0, 0];
  ok(near(x(60), 5), `half influence: halfway (${x(60)})`);
  st.influence = 1;
  st.fadeIn = 10;
  o.pos = [0, 0, 0];
  ok(near(x(25), 1.25), `fading in: a quarter of the way at 2.5 of its value (${x(25)})`);
  st.fadeIn = 0;
  // an added layer on top
  const up: Action = { id: "up", name: "Bob", tracks: [{ prop: "pos", keys: [{ f: 0, v: [0, 1, 0], e: "linear" }, { f: 10, v: [0, 3, 0], e: "linear" }] }] };
  s.actions!.push(up);
  const add = newStrip(up, "s2", 1, 20);
  add.blend = "add";
  o.nla!.push(add);
  applyFrame(s, 25);
  ok(near(o.pos[0], 2.5) && near(o.pos[1], 2), `the bob adds on top: ${o.pos}`);
  // keyed influence
  s.tracks.push({ obj: o.id, prop: `nla.${add.id}.influence`, keys: [{ f: 20, v: [0], e: "linear" }, { f: 30, v: [1], e: "linear" }] });
  applyFrame(s, 25);
  ok(near(o.pos[1], 1), `its influence keyed to a half: ${o.pos[1]}`);
  o.nla = o.nla!.filter((x2) => x2 !== add);
  s.tracks = s.tracks.filter((t) => !t.prop.startsWith("nla."));
  // back to keys: the same motion, as plain keys
  const before = [20, 30, 45, 60].map(x);
  stripToKeys(s, o, st);
  ok(!o.nla?.length && s.tracks.some((t) => t.obj === o.id && t.prop === "pos"), "the strip is keys again");
  const after = [20, 30, 45, 60].map(x);
  // (the jump where one repeat meets the next becomes a key a hundredth of a frame before it)
  ok(after.every((v, i) => Math.abs(v - before[i]) < 0.01), `the same motion: ${before} → ${after}`);
});

test("3D drivers: formulas read like maths, and a driver follows another object", () => {
  const val = (src: string, env: Record<string, number> = {}) => {
    const f = compileExpr(src);
    return typeof f === "string" ? f : f(env);
  };
  ok(val("1 + 2 * 3 ^ 2") === 19, "powers before products before sums");
  ok(val("-2 ^ 2") === -4, "the minus after the power");
  ok(val("max(1, 4, 2) + min(3, 5)") === 7, "functions with several arguments");
  ok(val("frame > 10 ? 1 : 0", { frame: 12 }) === 1 && val("frame > 10 ? 1 : 0", { frame: 3 }) === 0, "choosing with ? :");
  ok(Math.abs((val("sin(pi / 2) + rad(180)") as number) - (1 + Math.PI)) < 1e-12, "sin, pi, rad");
  ok(val("clamp(5)") === 1 && val("lerp(0, 10, 0.25)") === 2.5, "clamp and lerp");
  ok(typeof val("1 +") === "string" && typeof val("foo(1)") === "string" && typeof val("2 3") === "string" && typeof val("(1") === "string", "broken formulas say so");
  ok(Number.isNaN(val("a + 1") as number), "an unknown name gives no number (and leaves the property alone)");
  ok(exprNames("sin(t) * k + frame").join() === "t,k,frame", "the names a formula reads");
  const s = newScene("drv", { cube: "Cube", light: "Light", camera: "Camera" });
  const a = s.objs.find((x) => x.mesh)!;
  const b = meshObj("B", primitiveMesh("cube"));
  s.objs.push(b);
  s.tracks.push({ obj: a.id, prop: "pos", keys: [{ f: 0, v: [0, 0, 0], e: "linear" }, { f: 10, v: [2, 0, 0], e: "linear" }] });
  b.drivers = [{ id: "d", prop: "rot", ch: 2, expr: "ax * 45 + frame", vars: [{ name: "ax", obj: a.id, prop: "pos", ch: 0 }], on: true }];
  applyFrame(s, 5);
  ok(Math.abs(b.rot[2] - (1 * 45 + 5)) < 1e-9, `B turns by A's place and the frame: ${b.rot[2]}`);
  b.drivers[0].on = false;
  b.rot = [0, 0, 0];
  applyFrame(s, 5);
  ok(b.rot[2] === 0, "switched off: left alone");
});

test("3D retarget: bones are matched by their names and a Mixamo-style motion lands on another rig", () => {
  const roles = (n: string) => boneRole(n);
  const cases: [string, string | null][] = [
    ["mixamorig:Hips", "hips"], ["mixamorig:LeftArm", "l.upperarm"], ["mixamorig:RightForeArm", "r.forearm"], ["mixamorig:LeftUpLeg", "l.thigh"],
    ["mixamorig:RightLeg", "r.shin"], ["mixamorig:LeftHandIndex2", "l.index2"], ["DEF-upper_arm.L", "l.upperarm"], ["thigh_r", "r.thigh"],
    ["lowerarm_l", "l.forearm"], ["Hand.R", "r.hand"], ["neck_01", "neck"], ["Head", "head"], ["spine.003", "spine"], ["pelvis", "hips"], ["HeadTop_End", null],
  ];
  for (const [n, want] of cases) ok(roles(n) === want, `${n} → ${roles(n)} (${want})`);
  // a T-posed source and an A-posed target with other names and sizes
  const src = armatureObj("Mixamo", "mixamorig:Hips");
  const sh = src.arm!.bones[0];
  sh.head = [0, 1, 0];
  sh.tail = [0, 1.2, 0];
  src.arm!.bones.push(
    { id: "sSp", name: "mixamorig:Spine", parent: sh.id, head: [0, 1.2, 0], tail: [0, 1.5, 0], roll: 0, connect: true, deform: true },
    { id: "sUA", name: "mixamorig:LeftArm", parent: "sSp", head: [0.2, 1.5, 0], tail: [0.7, 1.5, 0], roll: 0, connect: false, deform: true },
    { id: "sFA", name: "mixamorig:LeftForeArm", parent: "sUA", head: [0.7, 1.5, 0], tail: [1.2, 1.5, 0], roll: 0, connect: true, deform: true },
  );
  const dst = armatureObj("Rig", "pelvis");
  const dh = dst.arm!.bones[0];
  dh.head = [0, 0.9, 0];
  dh.tail = [0, 1.05, 0];
  dst.arm!.bones.push(
    { id: "dSp", name: "spine_01", parent: dh.id, head: [0, 1.05, 0], tail: [0, 1.3, 0], roll: 0, connect: true, deform: true },
    { id: "dUA", name: "upperarm_l", parent: "dSp", head: [0.15, 1.3, 0], tail: [0.5, 1.0, 0], roll: 0, connect: false, deform: true },
    { id: "dFA", name: "lowerarm_l", parent: "dUA", head: [0.5, 1.0, 0], tail: [0.85, 0.7, 0], roll: 0, connect: true, deform: true },
    { id: "dTail", name: "tail_01", parent: dh.id, head: [0, 0.9, -0.1], tail: [0, 0.8, -0.4], roll: 0, connect: false, deform: true },
  );
  dst.pos = [3, 0, 0];
  const s = { ...newScene("rt", { cube: "Cube", light: "Light", camera: "Camera" }) };
  s.objs.push(src, dst);
  s.tracks.push(
    { obj: src.id, prop: "pose.sUA.rot", keys: [{ f: 1, v: [0, 0, 0], e: "linear" }, { f: 10, v: [0, 0, 60], e: "linear" }] },
    { obj: src.id, prop: "pose.sFA.rot", keys: [{ f: 1, v: [0, 0, 0], e: "linear" }, { f: 10, v: [40, 0, 0], e: "linear" }] },
    { obj: src.id, prop: `pose.${sh.id}.pos`, keys: [{ f: 1, v: [0, 0, 0], e: "linear" }, { f: 10, v: [0, 0, 0.5], e: "linear" }] },
  );
  const map = boneMap(src.arm!, dst.arm!);
  ok(map.get("dUA") === "sUA" && map.get("dFA") === "sFA" && map.get(dh.id) === sh.id && map.get("dSp") === "sSp" && !map.has("dTail"), "matched by role, the tail left out");
  const res = retarget(s, src, dst, 1, 10, map);
  ok(res.mapped === 4 && res.missing.join() === "tail_01", `4 bones take the motion, without a pair: ${res.missing}`);
  s.tracks.push(...res.tracks);
  applyFrame(s, 10);
  // each matched bone turns in the world as its source turns from its own rest
  const quat = (m: THREE3.Matrix4) => new THREE3.Quaternion().setFromRotationMatrix(new THREE3.Matrix4().extractRotation(m));
  const Ps = poseMatrices(src, false, s),
    Rs = poseMatrices(src, true),
    Pt = poseMatrices(dst, false, s),
    Rt = poseMatrices(dst, true);
  for (const [d, sb] of [["dUA", "sUA"], ["dFA", "sFA"]]) {
    const ds = quat(Ps.get(sb)!).multiply(quat(Rs.get(sb)!).invert());
    const dt = quat(Pt.get(d)!).multiply(quat(Rt.get(d)!).invert());
    const ang = 2 * Math.acos(Math.min(1, Math.abs(ds.dot(dt))));
    ok(ang < 1e-3, `${d} turns as ${sb} does (off by ${((ang * 180) / Math.PI).toFixed(4)}°)`);
  }
  // the hips move scaled by the rigs' heights (0.9 / 1)
  const hp = new THREE3.Vector3().setFromMatrixPosition(Pt.get(dh.id)!),
    hr = new THREE3.Vector3().setFromMatrixPosition(Rt.get(dh.id)!);
  ok(Math.abs(hp.z - hr.z - 0.45) < 1e-4 && Math.abs(hp.y - hr.y) < 1e-6, `hips moved by ${hp.sub(hr).toArray().map((v) => v.toFixed(4))} (0, 0, 0.45)`);
  ok(!dst.pose?.dTail || dst.pose.dTail.rot.every((v) => v === 0), "the unmatched bone stays at rest");
});

/** The density's middle height (domain space) and the total. */
function smokeStats(fr: SmokeFrame) {
  let sum = 0,
    y = 0;
  for (let k = 0; k < fr.nz; k++)
    for (let j = 0; j < fr.ny; j++)
      for (let i = 0; i < fr.nx; i++) {
        const d = fr.data[(i + fr.nx * (j + fr.ny * k)) * 2];
        sum += d;
        y += d * (fr.min[1] + ((j + 0.5) / fr.ny) * (fr.max[1] - fr.min[1]));
      }
  return { sum, y: sum ? y / sum : 0 };
}

test("3D fluids: smoke rises from its source and goes round an obstacle; fire leaves smoke", () => {
  const s = newScene("smoke", { cube: "Cube", light: "Light", camera: "Camera" });
  s.start = 1;
  const dom = s.objs.find((o) => o.mesh)!;
  dom.fluid = { ...defaultDomain("smoke"), res: 24 };
  const src = meshObj("Src", primitiveMesh("icosphere"));
  src.pos = [0, -0.65, 0];
  src.scl = [0.25, 0.25, 0.25];
  src.fluid = defaultFlow("smoke", 1, 100);
  s.objs.push(src);
  const a = smokeStats(smokeAt(s, dom, 4)!),
    b = smokeStats(smokeAt(s, dom, 30)!);
  ok(a.sum > 0 && b.sum > a.sum, `smoke given off (${a.sum} → ${b.sum})`);
  ok(b.y > a.y + 0.25, `and it rose: middle height ${a.y.toFixed(3)} → ${b.y.toFixed(3)}`);
  // a slab above the source: no smoke inside it
  const slab = meshObj("Slab", primitiveMesh("cube"));
  slab.pos = [0, -0.1, 0];
  slab.scl = [0.6, 0.06, 0.6];
  slab.fluid = { role: "effector" };
  s.objs.push(slab);
  const fr = smokeAt(s, dom, 30)!;
  let inSlab = 0;
  for (let k = 0; k < fr.nz; k++)
    for (let j = 0; j < fr.ny; j++)
      for (let i = 0; i < fr.nx; i++) {
        const p = [0, 1, 2].map((ax) => fr.min[ax] + (([i, j, k][ax] + 0.5) / [fr.nx, fr.ny, fr.nz][ax]) * (fr.max[ax] - fr.min[ax]));
        if (Math.abs(p[0]) < 0.55 && Math.abs(p[1] + 0.1) < 0.03 && Math.abs(p[2]) < 0.55) inSlab += fr.data[(i + fr.nx * (j + fr.ny * k)) * 2];
      }
  ok(inSlab === 0, `nothing inside the obstacle (${inSlab})`);
  // fire: flames and the smoke they leave
  s.objs = s.objs.filter((o) => o !== slab);
  src.fluid = { ...defaultFlow("fire", 1, 100) };
  const f = smokeAt(s, dom, 20)!;
  let flame = 0,
    smoke = 0;
  for (let i = 0; i < f.data.length; i += 2) (smoke += f.data[i]), (flame += f.data[i + 1]);
  ok(flame > 0 && smoke > 0, `fire burns (${flame}) and smokes (${smoke})`);
  clearFluidCaches();
});

test("3D fluids: a ball of liquid falls, spreads over the floor of its box and keeps its amount", () => {
  const s = newScene("liquid", { cube: "Cube", light: "Light", camera: "Camera" });
  s.start = 1;
  const dom = s.objs.find((o) => o.mesh)!;
  dom.fluid = { ...defaultDomain("liquid"), res: 20 };
  const src = meshObj("Water", primitiveMesh("icosphere"));
  src.pos = [0, 0.4, 0];
  src.scl = [0.35, 0.35, 0.35];
  src.fluid = defaultFlow("liquid", 1, 1);
  s.objs.push(src);
  const m0 = liquidAt(s, dom, 1)!;
  const n0 = liquidCount(dom);
  const meanY = (m: MeshData) => {
    let y = 0;
    for (let i = 1; i < m.v.length; i += 3) y += m.v[i];
    return y / (m.v.length / 3);
  };
  ok(m0.f.length > 20 && n0 > 500, `a surface round ${n0} particles`);
  ok(Math.abs(meanY(m0) - 0.4) < 0.1, `it starts where the ball is (${meanY(m0).toFixed(3)})`);
  const m1 = liquidAt(s, dom, 45)!;
  ok(liquidCount(dom) === n0, "no liquid lost or made");
  ok(meanY(m1) < -0.6, `it fell to the floor (${meanY(m1).toFixed(3)})`);
  const b = bounds(m1)!;
  ok(b.min[1] > -1.05 && b.max[0] < 1.05 && b.min[0] > -1.05, "and stayed in its box");
  ok(b.max[0] - b.min[0] > 1.2, `spreading out across it (${(b.max[0] - b.min[0]).toFixed(2)} wide)`);
  clearFluidCaches();
});

test("3D collections: hidden together, instanced live from their origin; levels of detail by the camera's distance", () => {
  const s = newScene("coll", { cube: "Cube", light: "Light", camera: "Camera" });
  const cube = s.objs.find((o) => o.mesh)!;
  cube.pos = [1, 0, 0];
  const cone = meshObj("Cone", primitiveMesh("cone"));
  cone.pos = [1, 2, 0];
  s.objs.push(cone);
  const outer = newCollection(s, "Set", []);
  const inner = newCollection(s, "Props", [cube, cone], outer.id);
  ok(collMembers(s, outer.id).length === 2, "a collection holds what its inner ones hold");
  outer.show = false;
  ok(!collShown(s, cube, false) && collShown(s, cube, true), "hidden in the viewport with the outer one, still in the render");
  outer.show = true;
  inner.render = false;
  ok(collShown(s, cube, false) && !collShown(s, cube, true), "and the other way round");
  inner.render = true;
  inner.origin = [1, 0, 0];
  const e = emptyObj("Copy");
  e.instOf = inner.id;
  e.pos = [10, 0, 5];
  s.objs.push(e);
  const sc = new THREE3.Scene();
  const bld = new Builder(sc);
  bld.sync(s, { render: false, shading: "material" });
  sc.updateMatrixWorld(true);
  // drawn as instances: a set for each of the collection's meshes, shared by every empty showing it
  const sets = () => {
    const out: THREE3.InstancedMesh[] = [];
    bld.root.traverse((o) => (o as THREE3.InstancedMesh).isInstancedMesh && o.name.endsWith("_instances") && out.push(o as THREE3.InstancedMesh));
    return out;
  };
  const at = () =>
    sets().flatMap((im) =>
      Array.from({ length: im.count }, (_, i) => {
        const m = new THREE3.Matrix4();
        im.getMatrixAt(i, m);
        return new THREE3.Vector3().setFromMatrixPosition(m).toArray().map((v) => +v.toFixed(4)).join(",");
      }),
    );
  ok(sets().length === 2, `the instance shows both (${sets().length} sets of instances)`);
  ok(at().includes("10,0,5") && at().includes("10,2,5"), `placed from the collection's origin: ${at()}`);
  cone.pos = [1, 3, 0];
  bld.sync(s, { render: false, shading: "material" });
  ok(at().includes("10,3,5"), "moving the original moves the copy");
  // a second empty showing it: the same sets, one more instance each (no more meshes made)
  const e2 = emptyObj("Copy2");
  e2.instOf = inner.id;
  e2.pos = [-4, 0, 0];
  s.objs.push(e2);
  const geo = sets().map((im) => im.geometry);
  bld.sync(s, { render: false, shading: "material" });
  ok(sets().length === 2 && sets().every((im) => im.count === 2) && sets().every((im) => geo.includes(im.geometry)), `two empties: ${sets().map((im) => im.count)} instances in the same sets`);
  ok(at().includes("-4,3,0"), "the second where it stands");
  // the second selected: its copies drawn by themselves, to be outlined; the instances there drawn as nothing
  bld.setPicked([e2.id]);
  sc.updateMatrixWorld(true);
  const own = bld.instanceOutlines(e2.id);
  const spots = own.map((m) => new THREE3.Vector3().setFromMatrixPosition(m.matrixWorld).toArray().map((v) => +v.toFixed(4)).join(","));
  ok(own.length === 2 && spots.includes("-4,3,0") && spots.includes("-4,0,0") && !bld.instanceOutlines(e.id).length, `the selected one's copies, for the outline: ${spots}`);
  ok(own.every((m) => sets().some((im) => im.geometry === m.geometry)), "they share the instances' meshes");
  const empty = sets().every((im) => {
    const m = new THREE3.Matrix4();
    im.getMatrixAt(1, m);
    return new THREE3.Vector3().setFromMatrixScale(m).length() === 0;
  });
  ok(empty && at().includes("10,3,5"), "its instances drawn as nothing, the other's as they were");
  bld.setPicked([]);
  ok(!bld.instanceOutlines(e2.id).length && !at().includes("0,0,0"), "deselected: back among the instances");
  // the path tracer's render: plain copies under each empty
  bld.sync(s, { render: true, shading: "rendered" });
  const kids: THREE3.Object3D[] = [];
  bld.items.get(e.id)!.group.traverse((o) => (o as THREE3.Mesh).isMesh && o.name.startsWith("Copy_") && kids.push(o));
  ok(kids.length === 2 && !sets().length, `for the path tracer, copies of their own (${kids.length})`);
  s.objs = s.objs.filter((o) => o !== e2);
  // detail: further than 6 m from the camera, a quarter of the triangles
  const ball = meshObj("Ball", primitiveMesh("uvsphere"));
  ball.lod = [{ dist: 6, ratio: 0.25 }];
  s.objs.push(ball);
  const cam = s.objs.find((o) => o.id === s.cam)!;
  cam.pos = [0, 0, 20];
  cam.cons = [];
  const tris = () => {
    bld.sync(s, { render: true, shading: "material" });
    return bld.items.get(ball.id)!.mesh!.geometry.attributes.position.count / 3;
  };
  const far = tris();
  ok(lodLevel(s, ball) === 0, "far away: the lower level");
  cam.pos = [0, 0, 3];
  const nearT = tris();
  ok(lodLevel(s, ball) === -1 && far < nearT * 0.4, `near: all of it (${nearT} triangles, far ${far})`);
});

// ------------------------------------------------------------ stage 7: compositing, Grease Pencil, the fast render's extras

/** A picture of flat colours (rows of [r, g, b, a] 0…255, top first). */
function flatPic(w: number, h: number, px: (x: number, y: number) => number[]): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const img = new ImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) img.data.set(px(x, y), (y * w + x) * 4);
  c.getContext("2d")!.putImageData(img, 0, 0);
  return c;
}
const pxAt = (c: HTMLCanvasElement, x: number, y: number) => [...c.getContext("2d")!.getImageData(x, y, 1, 1).data];
const linkG = (nodes: ReturnType<typeof newCompNode>[], links: [number, string, number, string][]): NodeGraph => ({ nodes, links: links.map(([a, o, b, i]) => ({ a: nodes[a].id, out: o, b: nodes[b].id, in: i })) });

test("compositor: colour nodes give the numbers they should (invert, brightness, alpha over, mix, maths)", async () => {
  const s = newScene("comp", { cube: "Cube", light: "Light", camera: "Camera" });
  // left half grey 51 (0.2), right half red; the bottom row half see-through
  const img = flatPic(8, 4, (x, y) => (x < 4 ? [51, 51, 51, y === 3 ? 128 : 255] : [255, 0, 0, 255]));
  const inp: CompInputs = { w: 8, h: 4, frame: 1, image: img };
  const N = (t: string) => newCompNode(t, 0, 0);
  // invert
  let g = linkG([N("render"), N("invert"), N("composite")], [[0, "img", 1, "img"], [1, "img", 2, "img"]]);
  let out = await composite(s, g, inp);
  ok(Math.abs(pxAt(out, 1, 1)[0] - 204) <= 1 && pxAt(out, 6, 1)[1] === 255, `invert: 0.2 → 0.8 (${pxAt(out, 1, 1)}), red → cyan (${pxAt(out, 6, 1)})`);
  // brightness +0.1
  const bc = N("brightcontrast");
  bc.p.bright = 0.1;
  g = linkG([N("render"), bc, N("composite")], [[0, "img", 1, "img"], [1, "img", 2, "img"]]);
  out = await composite(s, g, inp);
  ok(Math.abs(pxAt(out, 1, 1)[0] - 77) <= 1, `brightness +0.1: 51 → 77 (${pxAt(out, 1, 1)[0]})`);
  // alpha over: the half see-through grey over white
  const rgb = N("rgb");
  rgb.p.c = [1, 1, 1, 1];
  g = linkG([N("render"), rgb, N("alphaover"), N("composite")], [[1, "c", 2, "back"], [0, "img", 2, "fore"], [2, "img", 3, "img"]]);
  out = await composite(s, g, inp);
  const mixed = Math.round(0.2 * (128 / 255) * 255 + 255 * (1 - 128 / 255));
  ok(Math.abs(pxAt(out, 1, 3)[0] - mixed) <= 2 && pxAt(out, 1, 3)[3] === 255, `alpha over white: ${mixed} expected (${pxAt(out, 1, 3)})`);
  // multiply mix with a constant half grey
  const mx = N("mix");
  mx.p.mode = "multiply";
  mx.p.b = [0.5, 0.5, 0.5, 1];
  g = linkG([N("render"), mx, N("composite")], [[0, "img", 1, "a"], [1, "img", 2, "img"]]);
  out = await composite(s, g, inp);
  ok(Math.abs(pxAt(out, 6, 1)[0] - 128) <= 1 && pxAt(out, 6, 1)[1] === 0, `multiply by 0.5: red 255 → 128 (${pxAt(out, 6, 1)})`);
  // maths on the depth: depth 4 m, minus 3 → white (1), clamped
  inp.depth = new Float32Array(32).fill(4);
  const m = N("math");
  m.p.op = "sub";
  m.p.b = 3;
  g = linkG([N("render"), m, N("composite")], [[0, "depth", 1, "a"], [1, "v", 2, "img"]]);
  ok(compNeeds(g).has("depth") && !compNeeds(g).has("ids"), "the graph asks for depth only");
  out = await composite(s, g, inp);
  ok(pxAt(out, 3, 2)[0] === 255, `depth 4 − 3 = 1 (${pxAt(out, 3, 2)})`);
  // nothing reaching the result: the render as it was
  out = await composite(s, { nodes: [N("render"), N("composite")], links: [] }, inp);
  ok(out === img, "unlinked result: the render itself");
});

test("compositor: blur keeps the average, curves and LUTs map colours, keying takes the green away", async () => {
  const s = newScene("comp2", { cube: "Cube", light: "Light", camera: "Camera" });
  const N = (t: string) => newCompNode(t, 0, 0);
  // a dot in the middle of black, blurred: spread out, about as bright in all
  const img = flatPic(33, 33, (x, y) => (Math.abs(x - 16) <= 1 && Math.abs(y - 16) <= 1 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const inp: CompInputs = { w: 33, h: 33, frame: 1, image: img };
  const bl = N("blur");
  bl.p.size = 6;
  const out = await composite(s, linkG([N("render"), bl, N("composite")], [[0, "img", 1, "img"], [1, "img", 2, "img"]]), inp);
  const sum = (c: HTMLCanvasElement) => [...c.getContext("2d")!.getImageData(0, 0, 33, 33).data].filter((_, i) => i % 4 === 0).reduce((a, b) => a + b, 0);
  const a0 = sum(img),
    a1 = sum(out);
  ok(pxAt(out, 16, 16)[0] < 200 && pxAt(out, 19, 16)[0] > 10 && Math.abs(a1 - a0) / a0 < 0.12, `blurred: centre ${pxAt(out, 16, 16)[0]}, beside ${pxAt(out, 19, 16)[0]}, total ${a0} → ${a1}`);
  // curves: the red channel turned upside down
  const cu = N("curves");
  (cu.p.curve as unknown as { r: number[][] }).r = [[0, 1], [1, 0]];
  const grey = flatPic(4, 4, () => [64, 64, 64, 255]);
  const c2 = await composite(s, linkG([N("render"), cu, N("composite")], [[0, "img", 1, "img"], [1, "img", 2, "img"]]), { w: 4, h: 4, frame: 1, image: grey });
  ok(Math.abs(pxAt(c2, 1, 1)[0] - 191) <= 2 && Math.abs(pxAt(c2, 1, 1)[1] - 64) <= 1, `red curve flipped: 64 → 191, green stays (${pxAt(c2, 1, 1)})`);
  // a .cube LUT
  const cube = parseCube("TITLE \"t\"\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
  ok(cube?.n === 2 && cube.data[4 * 1] === 1 && cube.data[4 * 7 + 2] === 1, "LUT read (red fastest)");
  // keying: green goes, red stays
  const gs = flatPic(4, 2, (x) => (x < 2 ? [30, 200, 40, 255] : [200, 30, 30, 255]));
  const k = N("keying");
  k.p.key = [30 / 255, 200 / 255, 40 / 255, 1];
  const c3 = await composite(s, linkG([N("render"), k, N("composite")], [[0, "img", 1, "img"], [1, "img", 2, "img"]]), { w: 4, h: 2, frame: 1, image: gs });
  ok(pxAt(c3, 0, 0)[3] < 10 && pxAt(c3, 3, 0)[3] > 245, `keyed: green see-through (${pxAt(c3, 0, 0)[3]}), red solid (${pxAt(c3, 3, 0)[3]})`);
});

test("compositor: ID masks have soft edges from the sub-samples, and the pointer picks the object", () => {
  // 2×1 picture at twice the size: the left pixel all object 1, the right half object 1 / half object 2
  const data = new Uint16Array([1, 1, 1, 2, 1, 1, 1, 2]);
  const inp: CompInputs = { w: 2, h: 1, frame: 1, image: document.createElement("canvas"), ids: { data, ss: 2, objs: ["a", "b"] } };
  const m = idMask(inp, new Set(["a"]));
  ok(m[0] === 255 && Math.abs(m[4] - 128) <= 1, `mask of a: 255 and half (${m[0]}, ${m[4]})`);
  const mb = idMask(inp, new Set(["b"]));
  ok(mb[0] === 0 && Math.abs(mb[4] - 128) <= 1, "mask of b: none and half");
  ok(idAt(inp, 0.1, 0.5) === "a" && idAt(inp, 0.95, 0.5) === "b", "picked under the pointer");
});

test("compositor in the render: passes reach the graph (depth in metres, object IDs, albedo), the result is the composite", async () => {
  const s = newScene("compr", { cube: "Cube", light: "Light", camera: "Camera" });
  s.render.w = 96;
  s.render.h = 54;
  const cube = s.objs.find((o) => o.mesh)!;
  cube.mat!.color = "#3366cc";
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [0, 0, 6];
  cam.rot = [0, 0, 0];
  // depth mapped 4…8 m to white…black, the cube's mask over it in red
  const N = (t: string) => newCompNode(t, 0, 0);
  const r = N("render"),
    mr = N("maprange"),
    idm = N("idmask"),
    mix = N("mix"),
    out = N("composite");
  Object.assign(mr.p, { fromMin: 4, fromMax: 8, toMin: 1, toMax: 0 });
  idm.p.target = cube.id;
  mix.p.b = [1, 0, 0, 1];
  s.comp = { use: true, graph: linkG([r, mr, idm, mix, out], [[0, "depth", 1, "v"], [1, "v", 3, "a"], [2, "mask", 3, "fac"], [3, "img", 4, "img"]]) };
  const res = await renderStill(s, { cancel: false });
  const I = res.inputs!;
  ok(!!I.depth && !!I.ids, "depth and IDs were rendered (the graph reads them)");
  const mid = I.depth![(27 * 96 + 48) | 0];
  ok(Math.abs(mid - 5) < 0.05, `depth at the cube's front: 5 m (${mid.toFixed(3)})`);
  ok(I.depth![0] === FAR, "nothing at the corner: far");
  const c = pxAt(res.image, 48, 27),
    corner = pxAt(res.image, 2, 2);
  ok(c[0] > 240 && c[1] < 15 && corner[0] < 15, `the cube red (${c}), the far corner black (${corner})`);
  // albedo: the material colour without light
  s.comp = undefined;
  s.render.passes = { albedo: true, mist: true };
  const res2 = await renderStill(s, { cancel: false });
  const al = pxAt(res2.passes.albedo!, 48, 27);
  ok(Math.abs(al[0] - 0x33) <= 2 && Math.abs(al[1] - 0x66) <= 2 && Math.abs(al[2] - 0xcc) <= 2, `albedo = #3366cc (${al})`);
  ok(pxAt(res2.passes.mist!, 2, 2)[0] === 255, "mist: far is white");
  void defaultComp;
});

test("Grease Pencil: bands face the camera, fills close, the eraser splits strokes, drawings hold until the next", () => {
  const st: GPStroke = { p: [0, 0, 0, 1, 1, 0, 0, 1, 2, 0, 0, 0.5], mat: 0, w: 0.2 };
  const eye = new THREE3.Vector3(1, 0, 5);
  const g = strokeBands([st], eye, 1);
  const pos = g.getAttribute("position");
  ok(pos.count === 6 && g.index!.count === 12, `two vertices a point, two triangles a segment (${pos.count}, ${g.index!.count})`);
  // the band of the middle point: across the line and across the view (along y here), as wide as the line
  const a = new THREE3.Vector3().fromBufferAttribute(pos, 2),
    b = new THREE3.Vector3().fromBufferAttribute(pos, 3);
  ok(Math.abs(a.distanceTo(b) - 0.2) < 1e-6 && Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.z - b.z) < 1e-6, `full width ${a.distanceTo(b).toFixed(3)} along y`);
  const c = new THREE3.Vector3().fromBufferAttribute(pos, 4),
    d = new THREE3.Vector3().fromBufferAttribute(pos, 5);
  ok(Math.abs(c.distanceTo(d) - 0.1) < 1e-6, "half pressure: half as wide");
  // a closed square fills with two triangles
  const sq: GPStroke = { p: [0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1], mat: 0, w: 0.1, cyclic: true };
  ok(strokeFills([sq]).index!.count === 6, "square filled with two triangles");
  // erasing the middle of a line leaves two strokes
  const line: GPStroke = { p: Array.from({ length: 11 }, (_, i) => [i / 10, 0, 0, 1]).flat(), mat: 0, w: 0.1 };
  const fr = { f: 1, strokes: [line] };
  ok(eraseAt(fr, new THREE3.Vector3(0.5, 0, 0), 0.12) && fr.strokes.length === 2, `split in two (${fr.strokes.length})`);
  ok(fr.strokes.every((x) => x.p.length / 4 >= 2), "both pieces kept");
  // drawings on frames 1 and 10: frame 5 shows frame 1's, the onion skin sees the next one
  const gp = newGP();
  const l = gp.layers[0];
  drawFrame(l, 1).strokes.push(st);
  drawFrame(l, 10).strokes.push(sq);
  ok(frameAt(l, 5)?.f === 1 && frameAt(l, 10)?.f === 10 && !frameAt(l, 0), "a drawing holds until the next");
  const on = onionFrames(l, 5, 1, 1);
  ok(on.length === 1 && on[0][0].f === 10 && on[0][1] === 1, "onion skin: the next drawing");
  // thinning and smoothing
  const dense: number[] = [];
  for (let i = 0; i <= 100; i++) dense.push(i / 100, Math.sin(i) * 0.001, 0, 1);
  const thin = thinStroke(dense, 0.05);
  ok(thin.length / 4 <= 22 && thin.length / 4 >= 19, `thinned to ${thin.length / 4} points`);
  const sm = smoothStroke(dense, 3);
  ok(sm[0] === dense[0] && Math.abs(sm[50 * 4 + 1]) < Math.abs(dense[50 * 4 + 1]) + 1e-9, "smoothed, the ends stay");
});

test("Line Art: a cube's silhouette and creases from the camera, hidden edges left out", () => {
  const s = newScene("la", { cube: "Cube", light: "Light", camera: "Camera" });
  const cube = s.objs.find((o) => o.mesh)!;
  cube.pos = [0, 0, 0];
  const pen = emptyObj("Line Art");
  pen.gp = newGP();
  s.objs.push(pen);
  const la = { on: true, source: "scene" as const, crease: 40, creases: true, borders: true, width: 0.02, mat: 0 };
  const strokes = lineArt(s, pen, la, new THREE3.Vector3(7, 5, 7));
  let len = 0;
  for (const p of strokes) for (let i = 3; i < p.length; i += 3) len += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2], p[i + 2] - p[i - 1]);
  // a 2 m cube: the six silhouette edges and the three creases meeting at the near corner, 9 × 2 m
  ok(Math.abs(len - 18) < 0.3, `9 edges seen (${len.toFixed(2)} m in ${strokes.length} strokes)`);
  // a wall in front hides the cube
  const wall = meshObj("Wall", primitiveMesh("cube"));
  wall.pos = [3.5, 2.5, 3.5];
  wall.scl = [1.5, 1.5, 1.5];
  s.objs.push(wall);
  const s2 = lineArt(s, pen, { ...la, source: "obj", target: cube.id }, new THREE3.Vector3(7, 5, 7));
  let len2 = 0;
  for (const p of s2) for (let i = 3; i < p.length; i += 3) len2 += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2], p[i + 2] - p[i - 1]);
  ok(len2 < len * 0.6, `behind the wall: less of it (${len2.toFixed(2)} m)`);
  // joining segments
  const V = (x: number, y: number) => new THREE3.Vector3(x, y, 0);
  const ch = chain([[V(0, 0), V(1, 0)], [V(2, 0), V(1, 0)], [V(5, 5), V(6, 5)]], 1e-4);
  ok(ch.length === 2 && ch.some((p) => p.length === 9), "end-to-end segments joined into one stroke");
});

test("fast render extras: reflections, AO, contact shadows and a reflection probe change the picture; LOD follows the viewer", async () => {
  const s = newScene("fx", { cube: "Cube", light: "Light", camera: "Camera" });
  s.render.w = 160;
  s.render.h = 90;
  const floor = meshObj("Floor", primitiveMesh("plane"));
  floor.scl = [5, 1, 5];
  floor.pos = [0, -1, 0];
  floor.mat = { ...defaultMat(), rough: 0.1 };
  s.objs.push(floor);
  const ball = meshObj("Ball", primitiveMesh("uvsphere"));
  ball.pos = [2.2, 0, 0];
  ball.mat = { ...defaultMat(), metal: 1, rough: 0.05 };
  s.objs.push(ball);
  const plain = await renderStill(s, { cancel: false });
  s.render.fx = { ...defaultFx(), ssr: true, ao: true, contact: true };
  const probe = emptyObj("Probe");
  probe.probe = { kind: "reflect", radius: 4, strength: 1 };
  probe.pos = [2.2, 0, 0];
  s.objs.push(probe);
  const fx = await renderStill(s, { cancel: false });
  const A = plain.image.getContext("2d")!.getImageData(0, 0, 160, 90).data,
    B = fx.image.getContext("2d")!.getImageData(0, 0, 160, 90).data;
  let diff = 0;
  for (let i = 0; i < A.length; i += 4) diff += Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
  ok(diff / (160 * 90) > 3, `the picture changed (mean difference ${(diff / (160 * 90)).toFixed(1)})`);
  // levels of detail by the viewer's eye in the viewport
  ball.lod = [{ dist: 10, ratio: 0.3 }];
  ok(lodLevel(s, ball, [2.2, 0, 3]) === -1 && lodLevel(s, ball, [2.2, 0, 30]) === 0, "near the eye: all of it; far: the lower level");
});

test("smoke: lit by the main light (a sun's direction, a lamp's place in the box), fire gives a light in the render", () => {
  const vol = new THREE3.Mesh(new THREE3.BoxGeometry(1, 1, 1), volumeMaterial());
  vol.scale.set(2, 4, 2);
  vol.position.set(0, 2, 0);
  const sun = new THREE3.DirectionalLight(0xffcc88, 3);
  sun.position.set(0, 10, 0);
  sun.target.position.set(0, 0, 0);
  lightVolume(vol, sun);
  const U = (vol.material as THREE3.ShaderMaterial).uniforms;
  const L = U.uLight.value as THREE3.Vector3;
  ok(U.uPoint.value === 0 && L.y > 0.999, `sun from above: up in the box (${L.toArray().map((x) => x.toFixed(2))})`);
  ok((U.uLightCol.value as THREE3.Color).r === 1 && (U.uLightCol.value as THREE3.Color).b < 0.6, "warm light colour");
  const lamp = new THREE3.PointLight(0xffffff, 10);
  lamp.position.set(2, 2, 0);
  lightVolume(vol, lamp);
  const P = U.uLightPos.value as THREE3.Vector3;
  ok(U.uPoint.value === 1 && Math.abs(P.x - 1) < 1e-6 && Math.abs(P.y) < 1e-6, `lamp at (2, 2, 0): (1, 0, 0) in the box (${P.toArray()})`);
  // a burning domain built for the render has its fire light
  clearFluidCaches();
  const s = newScene("fire", { cube: "Cube", light: "Light", camera: "Camera" });
  const dom = s.objs.find((o) => o.mesh)!;
  dom.scl = [1.5, 2, 1.5];
  dom.fluid = { ...defaultDomain("smoke"), res: 20 };
  const src = meshObj("Burner", primitiveMesh("uvsphere"));
  src.pos = [0, -1.4, 0];
  src.scl = [0.4, 0.4, 0.4];
  src.fluid = defaultFlow("fire", 1, 100);
  s.objs.push(src);
  s.frame = 12;
  const b = new Builder(new THREE3.Scene());
  b.sync(s, { render: true, shading: "rendered" });
  const fire = b.items.get(dom.id)?.fire;
  ok(!!fire && fire.visible && fire.intensity > 0, `a fire light (${fire?.intensity.toFixed(1)} cd)`);
  clearFluidCaches();
});

// ------------------------------------------------------------ model import: the pictures beside the model

test("model import: an OBJ's .mtl and a glTF's pictures found beside it, the right way up; one mesh a material; picture names matched to meshes", async () => {
  const { importModel } = await import("../../src/scene3d/io");
  const tf = await import("../../src/scene3d/texfind");
  // the fixture's picture: red top-left, green top-right, blue bottom-left, white bottom-right
  const corners = (u: string) =>
    new Promise<{ tl: number[]; bl: number[] }>((res, rej) => {
      const i = new Image();
      i.onload = () => {
        const c = document.createElement("canvas");
        c.width = i.width;
        c.height = i.height;
        const g = c.getContext("2d")!;
        g.drawImage(i, 0, 0);
        res({ tl: [...g.getImageData(2, 2, 1, 1).data.slice(0, 3)], bl: [...g.getImageData(2, i.height - 3, 1, 1).data.slice(0, 3)] });
      };
      i.onerror = () => rej(new Error("picture did not load"));
      i.src = u;
    });
  // glTF: its UVs start at the picture's top, the scene's textures load flipped: the picture is stored turned over
  const g = await importModel("/tests/fixtures/tex/q.gltf");
  const gm = g.objs.find((o) => o.mat)!.mat!;
  ok(!!gm.map && gm.color === "#ffffff", "glTF: the external picture is in, the colour white");
  const gc = await corners(gm.map!);
  ok(gc.tl[2] > 200 && gc.tl[0] < 60 && gc.bl[0] > 200 && gc.bl[2] < 60, `glTF picture turned over (top-left ${gc.tl}, bottom-left ${gc.bl})`);
  // OBJ: two materials in one object → two meshes; the picture as it is (OBJ's UVs start at the bottom, like the scene's)
  const o = await importModel("/tests/fixtures/tex/two.obj");
  const skin = o.objs.find((x) => x.name === "skin"),
    plain = o.objs.find((x) => x.name === "plain");
  ok(!!skin?.mat?.map && !!plain?.mat && !plain.mat.map, `split by material: ${o.objs.map((x) => x.name)}`);
  ok(plain.mat.color === "#ff0000" && skin.mat.color === "#ffffff", `colours: ${plain.mat.color} / ${skin.mat.color}`);
  ok(skin.mesh!.f.length === 2 && plain.mesh!.f.length === 2, "each part keeps its own faces");
  const oc = await corners(skin.mat.map!);
  ok(oc.tl[0] > 200 && oc.tl[2] < 60 && oc.bl[2] > 200, `OBJ picture as it is (top-left ${oc.tl})`);
  // what pictures are by their names, and which mesh a set is for
  const cl = (n: string) => tf.classify(n);
  ok(cl("Body_BaseColor.png").slot === "color" && cl("Body_BaseColor.png").key === "body", "base colour");
  ok(cl("body_Normal_DX.png").slot === "normalDx" && cl("T_Body_ORM.png").slot === "orm" && cl("Body_MetallicRoughness.png").slot === "orm", "DX normals, packed ORM and glTF's metallicRoughness");
  ok(cl("wood_rough_2k.jpg").slot === "rough" && cl("wood_rough_2k.jpg").key === "wood" && cl("hair_d.tga").slot === "color" && cl("preview.png").slot === "skip", "short words, sizes dropped, previews skipped");
  const sets = tf.pictureSets(["x/Body_BaseColor.png", "x/Body_Normal.png", "x/Body_Roughness.png", "x/Head_BaseColor.png", "x/Head_Normal.png"]);
  ok(tf.matchSet(sets, ["Body"])?.key === "body" && tf.matchSet(sets, ["head_mesh"])?.key === "head" && !tf.matchSet(sets, ["eyes"]), "sets matched by mesh names");
  const bare = tf.pictureSets(["a/Image09C4AC80.png", "a/Image09C52D00.png", "a/Image09CCB780.png"]);
  ok(!tf.matchSet(bare, ["arms+neck", "__DEFAULT"]), "pictures whose names say nothing are left for the dialog");
  ok(tf.mtlRefs("map_Kd -s 1 1 1 -o 0 0 C:\\tex\\my wood.png\nmap_Bump -bm 0.5 n.png")[0] === "C:\\tex\\my wood.png", ".mtl options dropped, names with spaces kept");
});

test("3D: soft body pressure inflates it, a pin group holds full-weight vertices and pulls half-weight ones back", () => {
  const vol = (mm: MeshData) => {
    let v = 0;
    for (const f of mm.f)
      for (let k = 1; k + 1 < f.length; k++) {
        const [a, b, c] = [f[0], f[k], f[k + 1]].map((i) => new THREE3.Vector3(mm.v[i * 3], mm.v[i * 3 + 1], mm.v[i * 3 + 2]));
        v += a.dot(b.clone().cross(c)) / 6;
      }
    return v;
  };
  const s = clothScene();
  s.physics = { gravity: [0, 0, 0], substeps: 4 };
  // a flat cushion: pumped up, it gets thicker
  const flat = catmullClark(catmullClark(cube(0.5)));
  for (let i = 1; i < flat.v.length; i += 3) flat.v[i] *= 0.25;
  const ball = meshObj("Pillow", flat);
  ball.cloth = { ...defaultCloth("soft"), shape: 0, stretch: 0.6, pressure: 1.6 };
  s.objs = [ball];
  const v0 = vol(ball.mesh!);
  const pm = clothAt(s, ball, 40)!;
  const v1 = vol(pm);
  ok(v1 > v0 * 1.2, `inflated: ${v0.toFixed(3)} → ${v1.toFixed(3)}`);
  const thick = (mm: MeshData) => Math.max(...mm.v.filter((_, i) => i % 3 === 1)) - Math.min(...mm.v.filter((_, i) => i % 3 === 1));
  ok(thick(pm) > thick(flat) * 1.3, `thicker: ${thick(flat).toFixed(3)} → ${thick(pm).toFixed(3)}`);
  // a level strip: one edge pinned by weight 1, the rest swings down
  const s2 = clothScene();
  const strip = meshObj("Strip", grid(1, 4, 4));
  const n = vcount(strip.mesh!);
  const w = new Array(n).fill(0);
  for (let i = 0; i < 5; i++) w[i] = 1;
  strip.mesh!.w = { "vg:Pin": w };
  strip.cloth = { ...defaultCloth("cloth"), pinGroup: "vg:Pin" };
  s2.objs = [strip];
  const m = clothAt(s2, strip, 30)!;
  for (let i = 0; i < 5; i++) ok(near3(m.v.slice(i * 3, i * 3 + 3), strip.mesh!.v.slice(i * 3, i * 3 + 3), 1e-5), `weight 1 vertex ${i} stays`);
  const free = clothAt(s2, { ...strip, cloth: { ...strip.cloth, pinGroup: undefined }, id: "free" } as typeof strip, 30)!;
  ok(!near3(free.v.slice(0, 3), strip.mesh!.v.slice(0, 3), 0.05), "without the group nothing holds it");
  // half weight on the last row: it stays nearer its rest place than a free one
  const s3 = clothScene();
  const st2 = meshObj("Strip2", grid(1, 4, 4));
  const w2 = new Array(n).fill(0);
  for (let i = 0; i < 5; i++) w2[i] = 1;
  for (let i = 20; i < 25; i++) w2[i] = 0.6;
  st2.mesh!.w = { "vg:Pin": w2 };
  st2.cloth = { ...defaultCloth("cloth"), pinGroup: "vg:Pin" };
  s3.objs = [st2];
  const a = clothAt(s3, st2, 30)!;
  const d = (mm: MeshData) => Math.hypot(mm.v[22 * 3] - st2.mesh!.v[22 * 3], mm.v[22 * 3 + 1] - st2.mesh!.v[22 * 3 + 1], mm.v[22 * 3 + 2] - st2.mesh!.v[22 * 3 + 2]);
  ok(d(a) < d(m) * 0.7, `half-weight row pulled back (${d(a).toFixed(3)} vs free row ${d(m).toFixed(3)})`);
});

test("3D: ocean modifier makes a moving sea with foam on the crests, heights fit the wind", () => {
  const s = newScene("Sea", { cube: "C", light: "L", camera: "K" });
  const sea = meshObj("Sea", grid(1, 1, 1));
  const md = { ...defaultOcean(), size: 40, res: 48, foam: 0.8, choppy: 1.4 };
  sea.mods = [md];
  s.objs = [sea];
  s.frame = 0;
  const a = finalMesh(sea, false, false, null, s)!;
  ok(vcount(a) === 49 * 49, `its own grid: ${vcount(a)} vertices`);
  let lo = Infinity,
    hi = -Infinity;
  for (let i = 0; i < vcount(a); i++) (lo = Math.min(lo, a.v[i * 3 + 1])), (hi = Math.max(hi, a.v[i * 3 + 1]));
  // a 10 m/s wind: significant height about 2 m, the extremes a few metres apart
  ok(hi - lo > 0.8 && hi - lo < 8, `wave range ${(hi - lo).toFixed(2)} m`);
  ok(!!a.foam && a.foam.some((x) => x > 0.2) && a.foam.some((x) => x === 0), "foam on some crests, not everywhere");
  s.frame = 15;
  const b = finalMesh(sea, false, false, null, s)!;
  let moved = 0;
  for (let i = 0; i < vcount(a); i++) moved = Math.max(moved, Math.abs(b.v[i * 3 + 1] - a.v[i * 3 + 1]));
  ok(moved > 0.1, `the sea moves with the frames (${moved.toFixed(2)} m)`);
  const calm = finalMesh({ ...sea, mods: [{ ...md, wind: 3 }] }, false, false, null, s)!;
  let cr = 0;
  for (let i = 0; i < vcount(calm); i++) cr = Math.max(cr, Math.abs(calm.v[i * 3 + 1]));
  ok(cr < (hi - lo) / 2, `a light wind makes smaller waves (${cr.toFixed(2)})`);
  const j = finalMesh({ ...sea, mods: [{ ...md, spectrum: "jonswap" as const }] }, false, false, null, s)!;
  ok(j.v.some((x, i) => i % 3 === 1 && Math.abs(x) > 0.2), "JONSWAP waves too");
  const disp = finalMesh({ ...sea, mesh: grid(10, 4, 4), mods: [{ ...md, geo: "displace" as const }] }, false, false, null, s)!;
  ok(vcount(disp) === 25, "displace keeps the mesh's own vertices");
});

test("3D: metaballs melt into one surface on the family's first, a negative one cuts in", () => {
  const s = newScene("M", { cube: "C", light: "L", camera: "K" });
  const a = meshObj("Meta", { v: [], f: [] }, 180);
  a.meta = { ...defaultMeta("ball"), res: 0.1 };
  const b = meshObj("Meta.001", { v: [], f: [] }, 180);
  b.meta = defaultMeta("ball");
  b.pos = [1.4, 0, 0];
  s.objs = [a, b];
  const m = finalMesh(a, false, false, null, s)!;
  ok(m.f.length > 200 && m.f.every((f) => f.length === 4), `quads: ${m.f.length}`);
  ok(vcount(finalMesh(b, false, false, null, s)!) === 0, "the second draws nothing itself");
  // one piece spanning both (the middle point is inside: the blobs melted)
  let minX = Infinity,
    maxX = -Infinity;
  for (let i = 0; i < vcount(m); i++) (minX = Math.min(minX, m.v[i * 3])), (maxX = Math.max(maxX, m.v[i * 3]));
  ok(minX < -0.9 && maxX > 2.3, `spans both balls: ${minX.toFixed(2)} … ${maxX.toFixed(2)}`);
  const mid = m.v.filter((_, i) => i % 3 === 0).map((x, i) => [x, m.v[i * 3 + 1]]).filter(([x]) => Math.abs(x - 0.7) < 0.08);
  ok(mid.length > 0 && Math.max(...mid.map(([, y]) => Math.abs(y))) > 0.4, "a neck between them, not two separate balls");
  // closed: every edge is shared by two quads
  const cnt = new Map<string, number>();
  for (const f of m.f) for (let i = 0; i < 4; i++) {
    const p = f[i], q = f[(i + 1) % 4];
    const k = p < q ? `${p},${q}` : `${q},${p}`;
    cnt.set(k, (cnt.get(k) ?? 0) + 1);
  }
  ok([...cnt.values()].every((c) => c === 2), "a closed surface");
  const c = meshObj("Meta.002", { v: [], f: [] }, 180);
  c.meta = { ...defaultMeta("ball"), neg: true, r: 1.2 };
  c.pos = [0, 0.9, 0];
  s.objs.push(c);
  const cut = finalMesh(a, false, false, null, s)!;
  let topY = -Infinity;
  for (let i = 0; i < vcount(cut); i++) if (Math.abs(cut.v[i * 3]) < 0.1 && Math.abs(cut.v[i * 3 + 2]) < 0.1) topY = Math.max(topY, cut.v[i * 3 + 1]);
  ok(topY < 1.0, `the negative one dents the top (${topY.toFixed(2)})`);
});

test("3D: multires levels keep sculpted detail in their own frames, lower levels carry up", () => {
  const o = meshObj("Head", cube(1));
  const md: Extract<NonNullable<typeof o.mods>[number], { type: "multires" }> = { type: "multires", levels: 0, sculpt: 0, render: 0, on: true };
  o.mods = [md];
  addMultiresLevel(md);
  addMultiresLevel(md);
  ok(md.levels === 2 && md.sculpt === 2, "two levels");
  const smooth = finalMesh(o, false, false, null)!;
  ok(vcount(smooth) === vcount(catmullClark(catmullClark(cube(1)))), "level 2 = twice subdivided");
  // sculpt level 2: push vertex 0 out along its normal
  ok(beginMultires(o), "the level swaps in");
  const n0 = vcount(o.mesh!);
  const p0 = o.mesh!.v.slice(0, 3);
  const len = Math.hypot(p0[0], p0[1], p0[2]);
  for (let k = 0; k < 3; k++) o.mesh!.v[k] += (p0[k] / len) * 0.3;
  endMultires(o);
  ok(vcount(o.mesh!) === 8, "the base is back");
  const sculpted = finalMesh(o, false, false, null)!;
  ok(vcount(sculpted) === n0 && Math.hypot(sculpted.v[0], sculpted.v[1], sculpted.v[2]) > len + 0.25, "the detail is kept at level 2");
  md.sculpt = 1;
  const l1 = finalMesh(o, false, false, null)!;
  ok(vcount(l1) === vcount(catmullClark(cube(1))), "level 1 shows its own resolution");
  // the base turned: the detail turns with it (offsets in the vertices' frames)
  md.sculpt = 2;
  const bv = o.mesh!.v;
  const turned = { ...o, mesh: { ...o.mesh!, v: bv.map((x, i) => (i % 3 === 0 ? bv[i + 2] : i % 3 === 2 ? -bv[i - 2] : x)) } };
  const tm = finalMesh(turned, false, false, null)!;
  ok(Math.abs(Math.hypot(tm.v[0], tm.v[1], tm.v[2]) - Math.hypot(sculpted.v[0], sculpted.v[1], sculpted.v[2])) < 1e-3, "the bump follows the turned base");
  ok(!modsKey(o.mods).includes("disp"), "the cache key leaves the detail out");
});

// ------------------------------------------------------------ stage 8: NPR

/** A grey ball lit from the side by a sun, on black. */
function litBall() {
  const s = newScene("T", { cube: "Ball", light: "Sun", camera: "Camera" });
  const ball = s.objs[0];
  ball.mesh = primitiveMesh("uvsphere");
  ball.smooth = 180;
  ball.mat = { ...defaultMat("#bbbbbb"), rough: 1 };
  const sun = lightObj("Sun", "sun");
  sun.rot = [0, 90, 0];
  sun.light!.power = 4;
  sun.light!.shadow = false;
  const cam = s.objs[2];
  cam.pos = [0, 0, 6];
  cam.rot = [0, 0, 0];
  s.objs = [ball, sun, cam];
  s.world = { color: "#000000", strength: 0, showBg: false };
  s.render = { ...s.render, w: 96, h: 64, tone: "none", exposure: 0, transparent: true };
  return { s, ball, sun };
}
/** The row through the middle, inside the ball (3 pixels in from its edges). */
function ballRow(c: HTMLCanvasElement) {
  const d = c.getContext("2d")!.getImageData(0, 32, c.width, 1).data;
  const xs: number[] = [];
  for (let x = 0; x < c.width; x++) if (d[x * 4 + 3] === 255) xs.push(x);
  const a = xs[0] + 3,
    b = xs[xs.length - 1] - 3;
  return { lum: (x: number) => d[x * 4], a, b, mid: (a + b) / 2 };
}

test("3D NPR: toon shading lays the light in flat steps (dark side at the shadow tone), Shader → RGB reads the light", async () => {
  const { s, ball } = litBall();
  const job = { cancel: false };
  const smooth = ballRow((await renderStill(s, job)).image);
  const lit = (r: ReturnType<typeof ballRow>) => {
    // the lit half: whichever side is brighter
    const left = r.lum(r.a + 2) > r.lum(r.b - 2);
    const xs = Array.from({ length: Math.floor((r.b - r.a) / 2) - 4 }, (_, i) => (left ? r.a + i : r.b - i));
    return { min: Math.min(...xs.map(r.lum)), max: Math.max(...xs.map(r.lum)), dark: r.lum(left ? r.b : r.a) };
  };
  const s0 = lit(smooth);
  ok(s0.max - s0.min > 30, `without toon the light falls off smoothly (${s0.min}…${s0.max})`);
  ball.mat!.toon = { on: true, bands: 2, soft: 0.02, shade: 0.3 };
  const toon = lit(ballRow((await renderStill(s, job)).image));
  ok(toon.max - toon.min < 12, `toon: the lit side is one flat step (${toon.min}…${toon.max})`);
  ok(toon.dark > 40 && toon.dark < toon.max - 40, `the dark side is the shadow tone, not black (${toon.dark} vs ${toon.max})`);
  ball.mat!.toon.bands = 4;
  const r4 = ballRow((await renderStill(s, job)).image);
  const levels = new Set<number>();
  for (let x = r4.a; x <= r4.b; x++) levels.add(Math.round(r4.lum(x) / 12));
  ok(levels.size >= 3 && levels.size <= 7, `four steps: a few flat levels across the ball (${levels.size})`);
  ok(toonLevel({ on: true, bands: 2, soft: 0, shade: 0.25 }, 0.2) === 0.25 && toonLevel({ on: true, bands: 2, soft: 0, shade: 0.25 }, 0.8) === 1, "the ramp in numbers");
  // Shader → RGB → a constant ramp → emission: white where any light falls, black where none does
  delete ball.mat!.toon;
  const g = graphFromMat(ball.mat!);
  const out = g.nodes.find((n) => n.type === "output")!;
  out.p.color = [0, 0, 0];
  out.p.emitStr = 1;
  const sr = newNode("shaderRGB", 0, 0),
    rp = newNode("ramp", 0, 0);
  rp.p.interp = "const";
  rp.p.stops = [
    { t: 0, c: [0, 0, 0, 1] },
    { t: 0.002, c: [1, 1, 1, 1] },
  ];
  g.nodes.push(sr, rp);
  g.links = g.links.filter((l) => l.b !== out.id);
  g.links.push({ a: sr.id, out: "l", b: rp.id, in: "fac" }, { a: rp.id, out: "c", b: out.id, in: "emit" });
  ball.mat!.nodes = g;
  ball.mat!.useNodes = true;
  ok(!!compileGraph(g)?.shade, "the graph asks for the light");
  const cel = ballRow((await renderStill(s, job)).image);
  const hi = Math.max(cel.lum(cel.a), cel.lum(cel.b)),
    lo = Math.min(cel.lum(cel.a), cel.lum(cel.b));
  ok(hi > 230 && lo < 25, `cel shaded through the node: lit side ${hi}, dark side ${lo}`);
  // path tracing: the node's light is baked from the scene's lights
  s.render.engine = "path";
  s.render.samples = 2;
  const pt = ballRow((await renderStill(s, job)).image);
  const phi = Math.max(pt.lum(pt.a), pt.lum(pt.b)),
    plo = Math.min(pt.lum(pt.a), pt.lum(pt.b));
  ok(phi > 200 && plo < 40, `path traced too: ${phi} / ${plo}`);
});

test("3D NPR: toon steps over a path traced picture follow picture ÷ albedo", () => {
  const mk = (w: number, fill: (x: number) => number[]) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = 1;
    const g = c.getContext("2d")!;
    const im = g.createImageData(w, 1);
    for (let x = 0; x < w; x++) im.data.set([...fill(x), 255], x * 4);
    g.putImageData(im, 0, 0);
    return c;
  };
  // a ramp of light from dark to full over a 50% grey albedo
  const toLin = (v: number) => Math.pow(v / 255, 2.2);
  const toS = (v: number) => Math.round(Math.pow(v, 1 / 2.2) * 255);
  const img = mk(20, (x) => { const v = toS(0.5 * (x / 19)); return [v, v, v]; });
  const alb = mk(20, () => [toS(0.5), toS(0.5), toS(0.5)]);
  const s = newScene("P", { cube: "C", light: "L", camera: "K" });
  const c = s.objs[0];
  c.mat!.toon = { on: true, bands: 2, soft: 0, shade: 0.2 };
  const ids = { data: new Uint16Array(20).fill(1), ss: 1, objs: [c.id] };
  toonOver(img, alb, ids, s);
  const d = img.getContext("2d")!.getImageData(0, 0, 20, 1).data;
  const v = (x: number) => toLin(d[x * 4]);
  ok(Math.abs(v(2) - 0.1) < 0.03 && Math.abs(v(17) - 0.5) < 0.05, `two levels: shade ${v(2).toFixed(3)}, lit ${v(17).toFixed(3)}`);
  ok(Math.abs(v(15) - v(19)) < 0.02, "flat within the lit step");
});

test("3D NPR: outlines on silhouettes, by material and collection; holdouts cut the picture; light linking and light groups", async () => {
  const { s, cube } = renderScene();
  cube.mat = { ...defaultMat("#000000"), emissive: "#ffffff", emit: 1 };
  s.render.lines = { on: true, width: 3, color: "#ff0000", crease: 60, depth: 0.05, by: "all" };
  s.render.transparent = true;
  const job = { cancel: false };
  const row = (c: HTMLCanvasElement) => Array.from({ length: c.width }, (_, x) => lum(c, x, 32));
  const r1 = row((await renderStill(s, job)).image);
  const first = r1.findIndex((p) => p[3] > 200);
  ok(first > 0 && r1[first + 1][0] > 200 && r1[first + 1][1] < 80, `red just inside the edge (${r1[first + 1]})`);
  ok(r1[48][0] > 240 && r1[48][1] > 240, `white in the middle (${r1[48]})`);
  s.render.lines.by = "material";
  const r2 = row((await renderStill(s, job)).image);
  ok(r2[first + 1][1] > 200, "by material: this one has no outline");
  cube.mat.line = true;
  cube.mat.lineColor = "#00ff00";
  const r3 = row((await renderStill(s, job)).image);
  ok(r3[first + 1][1] > 200 && r3[first + 1][0] < 80, `its own colour (${r3[first + 1]})`);
  const coll = newCollection(s, "Inked");
  s.render.lines = { ...s.render.lines, by: "coll", coll: coll.id };
  cube.mat.line = false;
  const r4 = row((await renderStill(s, job)).image);
  ok(r4[first + 1][1] > 200 && r4[first + 1][2] > 200, "not in the collection: none");
  cube.colls = [coll.id];
  const r5 = row((await renderStill(s, job)).image);
  ok(r5[first + 1][0] > 200 && r5[first + 1][1] < 80, "in it: outlined");
  s.render.lines.on = false;
  // a holdout in front: see-through where it is, and the cube behind it does not show through
  const hole = meshObj("Hole", primitiveMesh("cube"));
  hole.scl = [0.3, 0.3, 0.3];
  hole.pos = [0, 0, 2];
  hole.mat = { ...defaultMat("#ff00ff"), holdout: true };
  s.objs.push(hole);
  const h1 = (await renderStill(s, job)).image;
  ok(lum(h1, 48, 32)[3] < 10, `see-through at the holdout (${lum(h1, 48, 32)})`);
  ok(lum(h1, 36, 32)[3] > 245, `the cube beside it still there (${lum(h1, 36, 32)})`);
  s.objs = s.objs.filter((o) => o !== hole);
  // linking: a sun that lights only the left cube
  const left = meshObj("Left", primitiveMesh("cube"));
  const right = meshObj("Right", primitiveMesh("cube"));
  left.scl = right.scl = [0.5, 0.5, 0.5];
  left.pos = [-1.2, 0, 0];
  right.pos = [1.2, 0, 0];
  left.mat = defaultMat("#cccccc");
  right.mat = defaultMat("#cccccc");
  const sun = lightObj("Sun", "sun");
  sun.light!.power = 4;
  sun.light!.shadow = false;
  sun.light!.group = "key";
  s.objs = [left, right, sun, s.objs.find((o) => o.kind === "camera")!];
  const both = (await renderStill(s, job)).image;
  const L0 = lum(both, 27, 32)[0],
    R0 = lum(both, 69, 32)[0];
  ok(L0 > 60 && Math.abs(L0 - R0) < 10, `unlinked: both lit alike (${L0}, ${R0})`);
  sun.light!.link = { mode: "only", ids: [left.id] };
  ok(lightSets(s)?.length === 2, "two sets of lights");
  const linked = (await renderStill(s, job)).image;
  const L1 = lum(linked, 27, 32)[0],
    R1 = lum(linked, 69, 32)[0];
  ok(Math.abs(L1 - L0) < 8 && R1 < 15, `linked: the left lit (${L1}), the right dark (${R1})`);
  // a light group: the compositor's node gets the group's light alone
  delete sun.light!.link;
  const fill = lightObj("Fill", "sun");
  fill.light!.color = "#ff0000";
  fill.light!.power = 4;
  fill.light!.shadow = false;
  s.objs.push(fill);
  const lg = newCompNode("lightgroup", 0, 0),
    co = newCompNode("composite", 0, 0);
  lg.p.group = "key";
  s.comp = { use: true, graph: linkG([lg, co], [[0, "img", 1, "img"]]) };
  ok(compNeeds(s.comp.graph).has("lg:key"), "the graph asks for the group");
  const res = await renderStill(s, job);
  ok(!!res.inputs?.groups?.key, "the group's picture was rendered");
  const g1 = lum(res.image, 27, 32)[0];
  s.comp = undefined;
  const all = lum((await renderStill(s, job)).image, 27, 32)[0];
  ok(Math.abs(g1 - L0) < 10 && all > g1 + 5, `the group alone (${g1}) is the key light, the full picture has both (${all})`);
});

// ------------------------------------------------------------ stage 8: remesh, dyntopo, retopology

const closedEdges = (m: MeshData) => {
  const cnt = new Map<string, number>();
  for (const f of m.f)
    for (let i = 0; i < f.length; i++) {
      const p = f[i],
        q = f[(i + 1) % f.length];
      const k = p < q ? `${p},${q}` : `${q},${p}`;
      cnt.set(k, (cnt.get(k) ?? 0) + 1);
    }
  return [...cnt.values()].every((c) => c === 2);
};

test("3D topology: quad remesh gives about the asked number of quads on the surface; even triangles; the modifier", () => {
  const ball = uvSphere(1, 48, 24);
  const q = quadRemesh(ball, 800);
  ok(q.f.every((f) => f.length === 4), "every face a quad");
  ok(q.f.length > 400 && q.f.length < 1600, `about 800 quads (${q.f.length})`);
  let worst = 0;
  for (let i = 0; i < vcount(q); i++) worst = Math.max(worst, Math.abs(Math.hypot(q.v[i * 3], q.v[i * 3 + 1], q.v[i * 3 + 2]) - 1));
  ok(worst < 0.03, `on the sphere (off by ${worst.toFixed(4)})`);
  ok(closedEdges(q), "closed");
  // even triangles: the edges near the asked length
  const tri = isoRemesh(cube(1), 0.25);
  ok(tri.f.every((f) => f.length === 3) && closedEdges(tri), "closed triangles");
  const lens: number[] = [];
  for (const f of tri.f) for (let i = 0; i < 3; i++) lens.push(Math.hypot(...[0, 1, 2].map((k) => tri.v[f[i] * 3 + k] - tri.v[f[(i + 1) % 3] * 3 + k]) as [number, number, number]));
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
  ok(mean > 0.18 && mean < 0.33 && Math.max(...lens) < 0.25 * 1.4, `edges about 0.25 (mean ${mean.toFixed(3)}, longest ${Math.max(...lens).toFixed(3)})`);
  const o = meshObj("Q", uvSphere(1, 32, 16));
  o.mods = [{ type: "remesh", size: 0.1, smooth: 2, mode: "quad", faces: 300, on: true }];
  const fm = finalMesh(o, false, false, null)!;
  ok(fm.f.every((f) => f.length === 4) && fm.f.length > 150 && fm.f.length < 600, `the modifier's quad mode (${fm.f.length})`);
});

test("3D topology: dyntopo splits edges under the brush only, and collapses them when the detail is coarse", () => {
  const m = toTriangles(grid(2, 4, 4));
  m.w = { "vg:G": new Array(vcount(m)).fill(1) };
  const n0 = m.f.length;
  const far = m.f.filter((f) => f.every((v) => m.v[v * 3] > 0.6)).map((f) => f.join());
  ok(dyntopo(m, new THREE3.Vector3(-0.5, 0, -0.5), 0.4, 0.1), "it changed");
  ok(m.f.length > n0 * 2, `more triangles (${n0} → ${m.f.length})`);
  const after = new Set(m.f.map((f) => f.join()));
  ok(far.every((k) => after.has(k)), "the far side untouched");
  ok(m.w!["vg:G"].length === vcount(m) && m.w!["vg:G"].every((x) => Math.abs(x - 1) < 1e-9), "the group's weights follow the new vertices");
  ok(closedEdges({ ...m, f: m.f }) === false, "still the open sheet it was");
  const fine = m.f.length;
  dyntopo(m, new THREE3.Vector3(-0.5, 0, -0.5), 0.6, 2);
  ok(m.f.length < fine, `a coarse detail takes them back down (${fine} → ${m.f.length})`);
  // every triangle keeps its orientation (normals up)
  ok(m.f.every((f) => {
    const [a, b, c] = f;
    const ux = m.v[b * 3] - m.v[a * 3], uz = m.v[b * 3 + 2] - m.v[a * 3 + 2];
    const vx = m.v[c * 3] - m.v[a * 3], vz = m.v[c * 3 + 2] - m.v[a * 3 + 2];
    return uz * vx - ux * vz > 0;
  }) || m.f.every((f) => {
    const [a, b, c] = f;
    const ux = m.v[b * 3] - m.v[a * 3], uz = m.v[b * 3 + 2] - m.v[a * 3 + 2];
    const vx = m.v[c * 3] - m.v[a * 3], vz = m.v[c * 3 + 2] - m.v[a * 3 + 2];
    return uz * vx - ux * vz < 0;
  }), "no triangle folded over");
});

test("3D topology: retopology snaps vertices onto the target's surface", () => {
  const s = newScene("RT", { cube: "C", light: "L", camera: "K" });
  const ball = meshObj("Ball", uvSphere(1, 32, 16));
  ball.pos = [0, 0.5, 0];
  const cage = meshObj("Cage", cube(0.8));
  s.objs = [ball, cage];
  cage.retopo = { target: ball.id, offset: 0 };
  snapOnto(s, cage, ball.id, [0, 1, 2, 3, 4, 5, 6, 7], 0, (x) => finalMesh(x, false, false, null, s));
  let worst = 0;
  for (let i = 0; i < 8; i++) worst = Math.max(worst, Math.abs(Math.hypot(cage.mesh!.v[i * 3], cage.mesh!.v[i * 3 + 1] - 0.5, cage.mesh!.v[i * 3 + 2]) - 1));
  ok(worst < 0.02, `the cage's corners on the ball (off by ${worst.toFixed(4)})`);
});

// ------------------------------------------------------------ stage 8: caches and the pose library

test("3D cache: every frame's mesh goes to USD and back as a vertex cache; Z-up stages and transforms read right", async () => {
  const s = newScene("Cache", { cube: "Box", light: "L", camera: "K" });
  const box = s.objs[0];
  const tr: Track = { obj: box.id, prop: "pos", keys: [] };
  setKey(tr, 1, [0, 0, 0], "linear");
  setKey(tr, 5, [4, 0, 0], "linear");
  s.tracks = [tr];
  s.start = 1;
  s.end = 5;
  const baked = await bakeFrames(s, new Set([box.id]), 1, 5);
  ok(baked.length === 1 && baked[0].frames.length === 5, "five frames of one mesh");
  const usd = writeUsda(s, baked, 1, 5);
  ok(usd.startsWith("#usda 1.0") && usd.includes("points.timeSamples") && usd.includes("faceVertexCounts = ["), "a USD stage with points over time and fixed polygons");
  const back = readUsda(usd, s.fps, 1);
  ok(back.length === 1 && back[0].name === "Box", `one mesh back (${back.map((o) => o.name)})`);
  const o = back[0];
  ok(o.cache?.pts.length === 5 && o.cache.start === 1, `a five-frame cache from frame 1 (${o.cache?.pts.length}, ${o.cache?.start})`);
  ok(o.mesh!.f.length === box.mesh!.f.length, "the same polygons");
  const t = newScene("T", { cube: "C", light: "L", camera: "K" });
  t.objs = [o];
  t.frame = 3;
  const m3 = finalMesh(o, false, false, null, t)!;
  const cx = m3.v.filter((_, i) => i % 3 === 0).reduce((a, b) => a + b, 0) / vcount(m3);
  ok(Math.abs(cx - 2) < 1e-3, `frame 3: the box half way (${cx.toFixed(4)})`);
  t.frame = 4.5;
  const m45 = finalMesh(o, false, false, null, t)!;
  const cx2 = m45.v.filter((_, i) => i % 3 === 0).reduce((a, b) => a + b, 0) / vcount(m45);
  ok(Math.abs(cx2 - 3.5) < 1e-3, `between frames: between their points (${cx2.toFixed(4)})`);
  ok(!!o.mesh!.uv && o.mesh!.uv.length === o.mesh!.f.length, "the UVs came along");
  // a Z-up stage in centimetres with a moved parent
  const zup = `#usda 1.0
(
    upAxis = "Z"
    metersPerUnit = 0.01
)
def Xform "Root"
{
    double3 xformOp:translate = (0, 0, 100)
    uniform token[] xformOpOrder = ["xformOp:translate"]
    def Mesh "Tri"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (100, 0, 0), (0, 100, 0)]
    }
}
`;
  const z = readUsda(zup, 30, 1);
  const v = z[0].mesh!.v;
  ok(z.length === 1 && Math.abs(v[1] - 1) < 1e-6 && Math.abs(v[3] - 1) < 1e-6 && Math.abs(v[7] - 1) < 1e-6 && Math.abs(v[8] + 1) < 1e-6, `Z up turned to Y up, centimetres to metres (${v.map((x) => +x.toFixed(3))})`);
  ok(!z[0].cache, "no cache for a still mesh");
});

test("3D cache: the glTF vertex cache has a morph target per frame keyed one after another", async () => {
  const s = newScene("G", { cube: "Box", light: "L", camera: "K" });
  const box = s.objs[0];
  const tr: Track = { obj: box.id, prop: "scl", keys: [] };
  setKey(tr, 1, [1, 1, 1], "linear");
  setKey(tr, 4, [2, 2, 2], "linear");
  s.tracks = [tr];
  const baked = await bakeFrames(s, new Set([box.id]), 1, 4);
  const glb = await cacheGlb(s, baked);
  const g = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) as ArrayBuffer, "");
  let mesh: THREE3.Mesh | null = null;
  g.scene.traverse((x) => (x as THREE3.Mesh).isMesh && (mesh = x as THREE3.Mesh));
  const mm = mesh as THREE3.Mesh | null;
  ok(!!mm && mm.geometry.morphAttributes.position?.length === 4, `four morph targets (${mm?.geometry.morphAttributes.position?.length})`);
  ok(g.animations.length === 1 && g.animations[0].tracks.some((x) => x.name.endsWith(".morphTargetInfluences")), "an animation of the morph weights");
  const tk = g.animations[0].tracks[0];
  ok(tk.times.length === 4 && tk.getInterpolation() === THREE3.InterpolateDiscrete, "stepped, one key a frame");
});

test("3D pose library: save, lay back on blended, mirror left and right", () => {
  const arm = armatureObj("Rig", "Root");
  const bones = arm.arm!.bones;
  const root = bones[0];
  bones.push({ id: "l", name: "Arm.L", parent: root.id, head: [0.2, 1, 0], tail: [0.6, 1, 0], roll: 0, connect: false, deform: true });
  bones.push({ id: "r", name: "Arm.R", parent: root.id, head: [-0.2, 1, 0], tail: [-0.6, 1, 0], roll: 0, connect: false, deform: true });
  arm.pose = { l: { pos: [0.1, 0, 0], rot: [0, 30, 40], scl: [1, 1, 1] } };
  const p = capturePose(arm, "Wave", null);
  ok(Object.keys(p.bones).length === 3 && p.bones["Arm.L"].rot[2] === 40, "every bone, by name");
  arm.pose = {};
  applyPose(arm, p, 0.5, false, null);
  const qOf = (r: number[]) => new THREE3.Quaternion().setFromEuler(new THREE3.Euler(...(r.map((x) => (x * Math.PI) / 180) as [number, number, number]), "XYZ"));
  const half = qOf(arm.pose.l.rot),
    full = qOf([0, 30, 40]);
  ok(Math.abs(half.angleTo(new THREE3.Quaternion()) - half.angleTo(full)) < 1e-4 && Math.abs(arm.pose.l.pos[0] - 0.05) < 1e-9, `half way in turn and move (${arm.pose.l.rot.map((x) => x.toFixed(1))})`);
  applyPose(arm, p, 1, false, null);
  ok(Math.abs(arm.pose.l.rot[1] - 30) < 1e-6, "all the way");
  arm.pose = {};
  applyPose(arm, p, 1, true, null);
  ok(arm.pose.r && Math.abs(arm.pose.r.rot[2] + 40) < 1e-6 && Math.abs(arm.pose.r.pos[0] + 0.1) < 1e-9 && arm.pose.l.rot[2] === 0, `mirrored onto the right arm (${arm.pose.r?.rot})`);
  ok(mirrorName("hand_l") === "hand_r" && mirrorName("LeftFoot") === "RightFoot" && mirrorName("L.thigh") === "R.thigh" && mirrorName("Spine") === "Spine", "the other side's names");
  arm.pose = {};
  applyPose(arm, p, 1, false, new Set(["r"]));
  ok(!arm.pose.l, "only the bones asked for");
});

// ------------------------------------------------------------ stage 8: stage 7's loose ends

test("3D render: depth and object ids bend like the picture through a distorting lens", () => {
  const L = { k1: -0.25, fw: 1 };
  const w = 40,
    h = 30;
  // a gradient of depth across the picture and the same as a canvas
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = x;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  const im = g.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) im.data.set([x * 6, 0, 0, 255], (y * w + x) * 4);
  g.putImageData(im, 0, 0);
  const pic = bendPicture(c, L, 1.2, w, h);
  const bd = bendData(d, 1, L, 1.2, w, h, false, -1);
  const px = pic.getContext("2d")!.getImageData(0, 0, w, h).data;
  let worst = 0;
  for (let y = 2; y < h - 2; y++)
    for (let x = 2; x < w - 2; x++) {
      const a = px[(y * w + x) * 4] / 6,
        b = bd[(h - 1 - y) * w + x];
      if (px[(y * w + x) * 4 + 3] > 250 && b >= 0) worst = Math.max(worst, Math.abs(a - b));
    }
  ok(worst < 0.6, `the depth bends where the picture does (off by ${worst.toFixed(2)} px)`);
  const moved = Math.abs(bd[15 * w + 2] - 2);
  ok(moved > 0.5, `and it did bend near the edge (${moved.toFixed(2)})`);
  const ids = new Uint16Array(w * h).fill(3);
  const bi = bendData(ids, 1, L, 1.2, w, h, true, 0);
  ok([...bi].every((x) => x === 3 || x === 0), "ids stay whole numbers (no mixing)");
});

test("3D compositor in linear light: light brighter than white survives until the end", async () => {
  const { s, cube } = renderScene();
  cube.mat = { ...defaultMat("#000000"), emissive: "#ffffff", emit: 4 };
  const N = (t: string) => newCompNode(t, 0, 0);
  const r = N("render"),
    m = N("mix"),
    out = N("composite");
  m.p.mode = "multiply";
  m.p.fac = 1;
  m.p.b = [0.25, 0.25, 0.25, 1];
  s.comp = { use: true, graph: linkG([r, m, out], [[0, "img", 1, "a"], [1, "img", 2, "img"]]) };
  const disp = lum((await renderStill(s, { cancel: false })).image, 48, 32)[0];
  s.comp.linear = true;
  const res = await renderStill(s, { cancel: false });
  const lin = lum(res.image, 48, 32)[0];
  ok(!!res.inputs?.hdr, "the render came in before its tone mapping");
  ok(disp < 80 && lin > 200, `a quarter of 4× white: display ${disp} (white clipped first), linear ${lin}`);
  // with nothing in between the result looks like the plain render
  s.comp = { use: true, linear: true, graph: linkG([N("render"), N("composite")], [[0, "img", 1, "img"]]) };
  cube.mat.emit = 0.5;
  const a = lum((await renderStill(s, { cancel: false })).image, 48, 32)[0];
  s.comp = undefined;
  const b = lum((await renderStill(s, { cancel: false })).image, 48, 32)[0];
  ok(Math.abs(a - b) <= 3, `a straight graph matches the render (${a} vs ${b})`);
});

test("Line Art follows the bones; Grease Pencil widths in pixels keep their size on screen", () => {
  const s = newScene("lab", { cube: "Cube", light: "Light", camera: "Camera" });
  const cube = s.objs.find((o) => o.mesh)!;
  const arm = armatureObj("Rig", "Bone");
  const bone = arm.arm!.bones[0];
  cube.skin = arm.id;
  cube.mesh!.w = { [bone.id]: new Array(vcount(cube.mesh!)).fill(1) };
  const pen = emptyObj("Line Art");
  pen.gp = newGP();
  s.objs.push(arm, pen);
  const la = { on: true, source: "obj" as const, target: cube.id, crease: 40, creases: true, borders: true, width: 0.02, mat: 0 };
  const top = (st: number[][]) => Math.max(...st.flatMap((p) => p.filter((_, i) => i % 3 === 1)));
  const rest = top(lineArt(s, pen, la, new THREE3.Vector3(7, 5, 7)));
  arm.pose = { [bone.id]: { pos: [0, 2, 0], rot: [0, 0, 0], scl: [1, 1, 1] } };
  const posed = top(lineArt(s, pen, la, new THREE3.Vector3(7, 5, 7)));
  ok(posed > rest + 1.5, `the lines rose with the bone (${rest.toFixed(2)} → ${posed.toFixed(2)})`);
  // pixel widths: a band twice as far is twice as wide in the world (the same on screen)
  const st: GPStroke = { p: [0, 0, -1, 1, 0.1, 0, -1, 1, 0, 0, -2, 1, 0.1, 0, -2, 1], mat: 0, w: 4 };
  const near = strokeBands([{ ...st, p: st.p.slice(0, 8) }], new THREE3.Vector3(0, 0, 0), 1, 0, false, 0.001);
  const far = strokeBands([{ ...st, p: st.p.slice(8) }], new THREE3.Vector3(0, 0, 0), 1, 0, false, 0.001);
  const wOf = (gm: THREE3.BufferGeometry) => {
    const p = gm.getAttribute("position");
    return Math.hypot(p.getX(0) - p.getX(1), p.getY(0) - p.getY(1), p.getZ(0) - p.getZ(1));
  };
  ok(Math.abs(wOf(near) - 0.004) < 1e-4 && Math.abs(wOf(far) / wOf(near) - 2) < 0.02, `4 px at 1 m: ${wOf(near).toFixed(4)} m, twice that at 2 m (${(wOf(far) / wOf(near)).toFixed(3)})`);
  const world = strokeBands([{ ...st, p: st.p.slice(8) }], new THREE3.Vector3(0, 0, 0), 1);
  ok(Math.abs(wOf(world) - 4) < 1e-6, "without it the width is world units");
});

test("3D smoke for the path tracer: the grid as blocks of fog as dense as the smoke in them", () => {
  const sc = new THREE3.Scene();
  const vol = new THREE3.Mesh(new THREE3.BoxGeometry(1, 1, 1), volumeMaterial());
  vol.scale.set(2, 2, 2);
  const n = 8;
  const data = new Uint8Array(n * n * n * 2);
  for (let z = 0; z < n; z++) for (let y = 0; y < n / 2; y++) for (let x = 0; x < n; x++) data[((z * n + y) * n + x) * 2] = 255;
  const tex = new THREE3.Data3DTexture(data, n, n, n);
  (vol.material as THREE3.ShaderMaterial).uniforms.uTex.value = tex;
  sc.add(vol);
  const undo = smokeProxies(sc, [vol]);
  const blocks: THREE3.Mesh[] = [];
  sc.traverse((o) => o.userData.smokeProxy && blocks.push(o as THREE3.Mesh));
  const vol8 = blocks.reduce((a, b) => a + b.scale.x * b.scale.y * b.scale.z, 0);
  ok(blocks.length >= 1 && blocks.length <= 8 && Math.abs(vol8 - 4) < 1e-6, `even smoke: a few whole blocks filling the lower half (${blocks.length}, ${vol8} m³)`);
  ok(blocks.every((b) => b.position.y < 0), "only in the lower half, where the smoke is");
  const fm = blocks[0].material as THREE3.Material & { density: number; isFogVolumeMaterial?: boolean };
  ok(fm.density > 1, `dense fog (${fm.density.toFixed(2)})`);
  undo();
  let left = 0;
  sc.traverse((o) => o.userData.smokeProxy && left++);
  ok(left === 0, "taken away again");
});

// ------------------------------------------------------------ stage 9: physics, part two

test("3D joints: a box on a hinge swings round its axis and keeps its distance; a fixed one holds", async () => {
  await physicsReady();
  const s = newScene("hinge", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  const box = meshObj("Bob", cube(0.2));
  box.pos = [1, 3, 0];
  box.rot = [0, 0, 30];
  box.body = { ...defaultBody("active"), shape: "box", damp: 0, angDamp: 0, rest: { pos: [1, 3, 0], rot: [0, 0, 30] } };
  // a hinge at (0, 3, 0) turning about Z
  const pin = emptyObj("Pin");
  pin.pos = [0, 3, 0];
  pin.joint = { ...defaultJoint("hinge"), a: box.id };
  s.objs.push(box, pin);
  s.start = 1;
  s.end = 120;
  applyFrame(s, 1);
  let far = 0,
    zOff = 0,
    low = Infinity;
  for (let f = 2; f <= 40; f++) {
    applyFrame(s, f);
    far = Math.max(far, Math.abs(Math.hypot(box.pos[0], box.pos[1] - 3) - 1));
    zOff = Math.max(zOff, Math.abs(box.pos[2]));
    low = Math.min(low, box.pos[1]);
  }
  ok(low < 2.2, `it swung down (lowest ${low.toFixed(2)})`);
  ok(far < 0.02 && zOff < 0.01, `on a circle round the pin, in its plane (off ${far.toFixed(3)}, z ${zOff.toFixed(3)})`);
  // its own turn follows the swing (the hinge holds the box's side to the pin)
  applyFrame(s, 25);
  const ang = Math.atan2(box.pos[1] - 3, box.pos[0]) * (180 / Math.PI);
  ok(Math.abs(((box.rot[2] - 30 - ang + 540) % 360) - 180) < 3, `turns with the swing (rot ${box.rot[2].toFixed(1)}, angle ${ang.toFixed(1)})`);
  // limited to ±20°: it stops at the limit
  pin.joint.limit = true;
  pin.joint.lo = -20;
  pin.joint.hi = 20;
  box.rot = [0, 0, 0];
  box.body.rest = { pos: [1, 3, 0], rot: [0, 0, 0] };
  box.pos = [1, 3, 0];
  applyFrame(s, 1);
  applyFrame(s, 60);
  const a2 = Math.atan2(box.pos[1] - 3, box.pos[0]) * (180 / Math.PI);
  ok(a2 > -23 && a2 < -15, `held at the limit (${a2.toFixed(1)}°)`);
  // fixed to the world: stays put
  pin.joint = { ...defaultJoint("fixed"), a: box.id };
  applyFrame(s, 1);
  applyFrame(s, 60);
  ok(Math.abs(box.pos[1] - 3) < 0.01 && Math.abs(box.pos[0] - 1) < 0.01, `a fixed joint holds it up (${box.pos.map((x) => x.toFixed(3))})`);
});

test("3D joints: a glued stack breaks when it is hit hard, and holds when it is not", async () => {
  await physicsReady();
  const run = (breakAt: number, speed: number) => {
    const s = newScene("glue", { cube: "Cube", light: "Light", camera: "Camera" });
    s.objs = s.objs.filter((o) => !o.mesh);
    const floor = meshObj("Floor", cube(1));
    floor.scl = [10, 0.1, 10];
    floor.body = { ...defaultBody("passive"), shape: "box" };
    const a = meshObj("A", cube(0.25));
    a.pos = [0, 0.35, 0];
    a.body = { ...defaultBody("active"), shape: "box", rest: { pos: [0, 0.35, 0], rot: [0, 0, 0] } };
    const b = meshObj("B", cube(0.25));
    b.pos = [0, 0.85, 0];
    b.body = { ...defaultBody("active"), shape: "box", rest: { pos: [0, 0.85, 0], rot: [0, 0, 0] } };
    const g = emptyObj("Glue");
    g.pos = [0, 0.6, 0];
    g.joint = { ...defaultJoint("fixed"), a: a.id, b: b.id, breakAt };
    // a ball thrown at the top block
    const ball = meshObj("Ball", uvSphere(0.15, 12, 8));
    ball.pos = [-3, 0.85, 0];
    ball.body = { ...defaultBody("active"), shape: "sphere", mass: 5, rest: { pos: [-3, 0.85, 0], rot: [0, 0, 0] } };
    s.objs.push(floor, a, b, g, ball);
    s.start = 1;
    s.end = 90;
    s.physics = { ...defaultPhysics(), gravity: [0, 0, 0] };
    // the ball flies in: keyed for its first frames would pin it, so it starts moving through a field instead
    const push = emptyObj("Push");
    push.pos = [-3, 0.85, 0];
    push.rot = [0, 90, 0];
    push.field = { type: "wind", strength: speed, radius: 1.2, size: 1, seed: 0 };
    s.objs.push(push);
    applyFrame(s, 1);
    applyFrame(s, 90);
    return { gap: Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]), broke: brokenJoints(90).has(g.id) };
  };
  const hard = run(20, 400);
  const tough = run(1e7, 400);
  ok(hard.broke, `a weak glue broke (gap ${hard.gap.toFixed(3)})`);
  ok(!tough.broke && Math.abs(tough.gap - 0.5) < 0.02, `a strong one held the blocks together (gap ${tough.gap.toFixed(3)})`);
});

test("3D fracture: Voronoi pieces fill the mesh, touch their neighbours, and fall apart as bodies", async () => {
  const m = cube(1);
  const pieces = fractureMesh(m, 10, 3);
  ok(pieces.length >= 8 && pieces.length <= 10, `${pieces.length} pieces`);
  const vol = pieces.reduce((a, p) => a + p.volume, 0);
  ok(Math.abs(vol - 8) < 0.05, `together they are the whole cube (${vol.toFixed(3)} of 8)`);
  ok(pieces.every((p) => p.next.length > 0), "each touches another");
  ok(pieces.every((p) => p.next.every((j) => pieces[j].next.includes(pieces.indexOf(p)))), "touching goes both ways");
  // each piece sits around its own middle, inside the cube
  ok(pieces.every((p) => p.center.every((c) => Math.abs(c) < 1)), "middles inside");
  // a bent shape breaks right: a ring loses its hole in no piece
  const ring = finalMesh(meshObj("T", primitiveMesh("torus")))!;
  const rp = fractureMesh(ring, 8, 1);
  const rv = rp.reduce((a, p) => a + p.volume, 0);
  const solid = (mm: MeshData) => {
    let v = 0;
    for (const f of mm.f)
      for (let k = 1; k + 1 < f.length; k++) {
        const A = new THREE3.Vector3().fromArray(mm.v, f[0] * 3),
          B = new THREE3.Vector3().fromArray(mm.v, f[k] * 3),
          C = new THREE3.Vector3().fromArray(mm.v, f[k + 1] * 3);
        v += A.dot(B.cross(C)) / 6;
      }
    return Math.abs(v);
  };
  ok(Math.abs(rv - solid(ring)) / solid(ring) < 0.03, `the ring's pieces hold its volume (${rv.toFixed(3)} vs ${solid(ring).toFixed(3)})`);
  // in a scene: bodies with glue between them
  await physicsReady();
  const s = newScene("frac", { cube: "Cube", light: "Light", camera: "Camera" });
  const c = s.objs.find((o) => o.mesh)!;
  c.pos = [0, 3, 0];
  const objs = fractureObj(s, c, c.mesh!, { count: 6, seed: 2, glue: true, breakAt: 1e9 });
  const glue = s.objs.filter((o) => o.joint);
  ok(objs.length >= 5 && glue.length >= objs.length - 1 && !c.visible && !c.render, `${objs.length} pieces, ${glue.length} joints, the cube hidden`);
  const before = objs.map((o) => o.pos.slice());
  s.start = 1;
  applyFrame(s, 1);
  applyFrame(s, 30);
  const fell = objs.every((o, i) => o.pos[1] < before[i][1] - 1);
  const shape = objs.every((o, i) => Math.abs(o.pos[0] - before[i][0]) < 0.02 && Math.abs(o.pos[1] - before[i][1] - (objs[0].pos[1] - before[0][1])) < 0.02);
  ok(fell && shape, "glued: they fall together, as one");
});

test("3D hair dynamics: strands hang under gravity, swing behind a moving head and lie on a collider", () => {
  const s = newScene("hd", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  s.start = 1;
  s.end = 100;
  const head = meshObj("Head", grid(1, 2, 2));
  head.pos = [0, 2, 0];
  head.rot = [0, 0, 20];
  // groomed standing up (a little bent), stiff 0: they fall over and hang
  const ps = { ...defaultParticles("H", "hair"), count: 30, segs: 6, length: 0.6, droop: 0.3, hairRand: 0, dyn: { on: true, stiff: 0, damp: 0.08, collide: false } };
  head.parts = [ps];
  s.objs.push(head);
  const tipY = (st: { n: number; segs: number; pts: Float32Array }) => {
    let y = 0;
    for (let i = 0; i < st.n; i++) y += st.pts[((i + 1) * (st.segs + 1) - 1) * 3 + 1];
    return y / st.n;
  };
  const at1 = hairAt(s, head, ps, 1)!;
  const rest = tipY(hairAt(s, head, ps, 1)!);
  ok(rest > 0.4 && Math.abs(tipY(at1) - rest) < 1e-6, `frame 1: groomed, standing up (tip ${tipY(at1).toFixed(3)})`);
  const at90 = hairAt(s, head, ps, 90)!;
  ok(tipY(at90) < -0.45, `then they hang down (tip ${tipY(at90).toFixed(3)})`);
  let worst = 0;
  for (let i = 0; i < at90.n; i++)
    for (let k = 0; k < at90.segs; k++) {
      const a = (i * (at90.segs + 1) + k) * 3;
      worst = Math.max(worst, Math.abs(Math.hypot(at90.pts[a + 3] - at90.pts[a], at90.pts[a + 4] - at90.pts[a + 1], at90.pts[a + 5] - at90.pts[a + 2]) - 0.1));
    }
  ok(worst < 1e-3, `strands keep their length (off ${worst.toExponential(1)})`);
  // stiff: they stay up
  ps.dyn.stiff = 1;
  ok(tipY(hairAt(s, head, ps, 90)!) > rest - 0.15, `stiff strands keep their shape (${tipY(hairAt(s, head, ps, 90)!).toFixed(3)} of ${rest.toFixed(3)})`);
  // a floor just under the head: hanging strands lie on it
  ps.dyn.stiff = 0;
  ps.dyn.collide = true;
  const floor = meshObj("Floor", grid(10, 1, 1));
  floor.pos = [0, 1.8, 0];
  floor.collision = { bounce: 0, friction: 0.5, kill: false };
  s.objs.push(floor);
  const lay = hairAt(s, head, ps, 90)!;
  let lowest = Infinity;
  for (let i = 0; i < lay.pts.length; i += 3) lowest = Math.min(lowest, lay.pts[i + 1]);
  ok(lowest > -0.21, `none falls through the floor below (lowest ${(lowest + 2).toFixed(3)} m, floor at 1.8)`);
  // the head moves right: the strands trail behind (left)
  s.objs.splice(s.objs.indexOf(floor), 1);
  ps.dyn.collide = false;
  ps.dyn.stiff = 0.5;
  s.tracks.push({ obj: head.id, prop: "pos", keys: [{ f: 1, v: [0, 2, 0], e: "linear" }, { f: 20, v: [3, 2, 0], e: "linear" }] });
  const mv = hairAt(s, head, ps, 12)!;
  let lag = 0;
  for (let i = 0; i < mv.n; i++) lag += mv.pts[((i + 1) * (mv.segs + 1) - 1) * 3] - mv.pts[i * (mv.segs + 1) * 3];
  ok(lag / mv.n < -0.05, `the tips trail behind the roots (${(lag / mv.n).toFixed(3)} m)`);
});

// ------------------------------------------------------------ stage 9: more modifiers

test("3D modifiers: bevel by angle, screw, skin, wireframe and weld build what they should", () => {
  const vol = (mm: MeshData) => {
    let v = 0;
    for (const f of mm.f)
      for (let k = 1; k + 1 < f.length; k++) {
        const A = new THREE3.Vector3().fromArray(mm.v, f[0] * 3),
          B = new THREE3.Vector3().fromArray(mm.v, f[k] * 3),
          C = new THREE3.Vector3().fromArray(mm.v, f[k + 1] * 3);
        v += A.dot(B.cross(C)) / 6;
      }
    return v;
  };
  const withMod = (m: MeshData, md: Modifier) => {
    const o = meshObj("M", m);
    o.mods = [md];
    return finalMesh(o)!;
  };
  // bevel: a cube's 12 edges each become a strip, its 8 corners each a triangle
  const bc = withMod(cube(1), { type: "bevel", width: 0.1, angle: 30, on: true });
  ok(bc.f.length === 6 + 12 + 8, `a bevelled cube has ${bc.f.length} faces (26)`);
  ok(vol(bc) > 7.6 && vol(bc) < 8, `a little smaller (${vol(bc).toFixed(3)})`);
  // a flat grid has no edge bent past 30°: nothing changes
  const g = grid(2, 4, 4);
  ok(withMod(g, { type: "bevel", width: 0.1, angle: 30, on: true }) === g || withMod(g, { type: "bevel", width: 0.1, angle: 30, on: true }).f.length === g.f.length, "a flat grid stays as it is");
  // screw: a line at x=1 swept round Y makes a closed tube of quads
  const line: MeshData = { v: [1, 0, 0, 1, 1, 0], f: [], e: [[0, 1]] };
  const tube = withMod(line, { type: "screw", axis: 1, angle: 360, steps: 16, height: 0, on: true });
  ok(tube.f.length === 16 && vcount(tube) === 32, `a 16-sided tube (${tube.f.length} faces, ${vcount(tube)} points)`);
  ok([...Array(vcount(tube)).keys()].every((i) => Math.abs(Math.hypot(tube.v[i * 3], tube.v[i * 3 + 2]) - 1) < 1e-6), "all at radius 1");
  // with a rise: a spring that does not close
  const spring = withMod(line, { type: "screw", axis: 1, angle: 720, steps: 32, height: 4, on: true });
  ok(vcount(spring) === 66 && Math.abs(Math.max(...spring.v.filter((_, i) => i % 3 === 1)) - 5) < 1e-6, `two turns rising 4 m (${vcount(spring)} points)`);
  // a point on the axis is shared: a cone
  const slope: MeshData = { v: [0, 1, 0, 1, 0, 0], f: [], e: [[0, 1]] };
  const cone = withMod(slope, { type: "screw", axis: 1, angle: 360, steps: 12, height: 0, on: true });
  ok(vcount(cone) === 13 && cone.f.every((f) => f.length >= 3), `a cone: one tip, a ring of 12 (${vcount(cone)} points)`);
  // skin: a hull round a line, about as thick as asked
  const sk = withMod({ v: [0, 0, 0, 0, 2, 0], f: [], e: [[0, 1]] }, { type: "skin", radius: 0.2, detail: 4, on: true });
  const r = Math.max(...[...Array(vcount(sk)).keys()].map((i) => Math.hypot(sk.v[i * 3], sk.v[i * 3 + 2])));
  ok(sk.f.length > 50 && Math.abs(r - 0.2) < 0.04, `a tube of radius ${r.toFixed(3)} (${sk.f.length} faces)`);
  ok(Math.abs(vol(sk)) > Math.PI * 0.04 * 2 * 0.8, `a closed hull (volume ${Math.abs(vol(sk)).toFixed(3)})`);
  // wireframe: a strut (6 faces) per edge
  const wf = withMod(grid(1, 1, 1), { type: "wireframe", thick: 0.02, on: true });
  ok(wf.f.length === 4 * 6, `a quad's frame: 4 struts (${wf.f.length / 6})`);
  // weld: two quads side by side with their own copies of the shared edge come together
  const two: MeshData = { v: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 2, 0, 0, 2, 1, 0, 1, 1, 0], f: [[0, 1, 2, 3], [4, 5, 6, 7]] };
  ok(vcount(withMod(two, { type: "weld", dist: 0.001, on: true })) === 6, "welded: 6 points");
});

test("3D modifiers: smooth, cast, wave and hook move the points as asked", () => {
  const withMod = (o: Obj3, md: Modifier, s?: Scene3) => {
    o.mods = [md];
    return finalMesh(o, false, false, null, s)!;
  };
  // smooth: a spike pulled back towards its neighbours
  const g = grid(2, 2, 2);
  const mid = [...Array(vcount(g)).keys()].find((i) => Math.abs(g.v[i * 3]) < 1e-6 && Math.abs(g.v[i * 3 + 2]) < 1e-6)!;
  g.v[mid * 3 + 1] = 1;
  const sm = withMod(meshObj("G", g), { type: "smooth", factor: 0.5, repeat: 1, on: true });
  ok(Math.abs(sm.v[mid * 3 + 1] - 0.5) < 1e-6, `the spike halves (${sm.v[mid * 3 + 1]})`);
  // cast to a sphere: a cube's corners and face middles end up equally far
  const cb = withMod(meshObj("C", catmullClark(cube(1))), { type: "cast", shape: "sphere", factor: 1, on: true });
  const rs = [...Array(vcount(cb)).keys()].map((i) => Math.hypot(cb.v[i * 3], cb.v[i * 3 + 1], cb.v[i * 3 + 2]));
  ok(Math.max(...rs) - Math.min(...rs) < 1e-6, `a ball (radii ${Math.min(...rs).toFixed(3)}…${Math.max(...rs).toFixed(3)})`);
  // wave: rings that move with time
  const s = newScene("w", { cube: "Cube", light: "Light", camera: "Camera" });
  const pl = meshObj("P", grid(4, 16, 16));
  s.objs.push(pl);
  const md: Modifier = { type: "wave", height: 0.2, width: 1, speed: 0.5, radial: true, on: true };
  s.frame = 1;
  const a = withMod(pl, md, s);
  const ys = a.v.filter((_, i) => i % 3 === 1);
  ok(Math.abs(Math.max(...ys) - 0.2) < 0.02 && Math.abs(Math.min(...ys) + 0.2) < 0.02, `up and down by 0.2 (${Math.min(...ys).toFixed(3)}…${Math.max(...ys).toFixed(3)})`);
  s.frame = 16;
  const b = withMod(pl, md, s);
  ok(a.v.some((y, i) => i % 3 === 1 && Math.abs(y - b.v[i]) > 0.05), "half a second later they have moved");
  // hook: the top of a cube follows an empty, the bottom stays (by a vertex group)
  const c = meshObj("Box", cube(1));
  const top = c.mesh!.v.map((_, i) => i).filter((i) => i % 3 === 1).map((i) => (c.mesh!.v[i] > 0 ? 1 : 0));
  c.mesh!.w = { "vg:top": top };
  const e = emptyObj("Handle");
  e.pos = [0, 1, 0];
  s.objs.push(c, e);
  const hk: Modifier = { type: "hook", target: e.id, strength: 1, radius: 0, group: "vg:top", on: true };
  hookAssign(s, c, hk);
  const still = withMod(c, hk, s);
  ok(still.v.every((x, i) => Math.abs(x - c.mesh!.v[i]) < 1e-9), "just assigned: nothing moves");
  e.pos = [0, 3, 0];
  const moved = withMod(c, hk, s);
  const ok2 = [...Array(vcount(c.mesh!)).keys()].every((i) => Math.abs(moved.v[i * 3 + 1] - c.mesh!.v[i * 3 + 1] - (top[i] ? 2 : 0)) < 1e-6);
  ok(ok2, "the top rose 2 m with the empty, the bottom stayed");
});

// ------------------------------------------------------------ stage 9: tools for animators

test("3D animation tools: motion paths follow the keys (objects and bones), ghosts sit at the frames around", () => {
  const s = newScene("mp", { cube: "Cube", light: "Light", camera: "Camera" });
  const c = s.objs.find((o) => o.mesh)!;
  s.start = 1;
  s.end = 21;
  s.tracks.push({ obj: c.id, prop: "pos", keys: [{ f: 1, v: [0, 0, 0], e: "linear" }, { f: 21, v: [10, 0, 0], e: "linear" }] });
  // a child goes along with its parent
  const kid = emptyObj("Kid");
  kid.parent = c.id;
  kid.pos = [0, 2, 0];
  s.objs.push(kid);
  const [pc, pk] = motionPaths(s, [{ o: c }, { o: kid }], 1, 21);
  ok(pc.pts.length === 63 && Math.abs(pc.pts[30] - 5) < 1e-6 && Math.abs(pc.pts[60] - 10) < 1e-6, `the cube's path: 0 → 5 → 10 m (${pc.pts[30]}, ${pc.pts[60]})`);
  ok(pc.keys.join() === "1,21", `its keys (${pc.keys})`);
  ok(Math.abs(pk.pts[31] - 2) < 1e-6 && Math.abs(pk.pts[30] - 5) < 1e-6, "the child rides along, 2 m up");
  // a bone's head follows the armature's keys
  const arm = armatureObj("Rig", "Bone");
  s.objs.push(arm);
  const bone = arm.arm!.bones[0];
  s.tracks.push({ obj: arm.id, prop: `pose.${bone.id}.pos`, keys: [{ f: 1, v: [0, 0, 0], e: "linear" }, { f: 21, v: [0, 4, 0], e: "linear" }] });
  const [pb] = motionPaths(s, [{ o: arm, bone: bone.id }], 1, 21);
  const rise = pb.pts[61] - pb.pts[1];
  ok(Math.abs(Math.hypot(pb.pts[60] - pb.pts[0], rise, pb.pts[62] - pb.pts[2]) - 4) < 1e-3, `the bone moved 4 m over the frames (${Math.hypot(pb.pts[60] - pb.pts[0], rise, pb.pts[62] - pb.pts[2]).toFixed(3)})`);
  ok(pb.keys.join() === "1,21", "the bone's keys");
  // the scene itself is untouched
  ok(s.frame === 1 && !arm.pose?.[bone.id], "worked out on a copy");
  // onion skin: two frames before, one after, every 5
  s.frame = 11;
  const gh = onionGhosts(s, [c], 11, { paths: false, onion: true, before: 2, after: 1, step: 5 });
  ok(gh.length === 3 && gh.map((g) => g.df).join() === "-5,-10,5", `ghosts at ${gh.map((g) => g.df)}`);
  const mid = (m: MeshData) => m.v.filter((_, i) => i % 3 === 0).reduce((a, x) => a + x, 0) / vcount(m);
  ok(Math.abs(mid(gh[0].m) - 2.5) < 1e-6 && Math.abs(mid(gh[1].m) - 0) < 1e-6 && Math.abs(mid(gh[2].m) - 7.5) < 1e-6, `where the cube was then (${gh.map((g) => mid(g.m).toFixed(2))})`);
});

test("3D animation tools: push, relax and breakdown move a pose against the keys either side", () => {
  const s = newScene("tw", { cube: "Cube", light: "Light", camera: "Camera" });
  const c = s.objs.find((o) => o.mesh)!;
  s.tracks.push({ obj: c.id, prop: "pos", keys: [{ f: 0, v: [0, 0, 0], e: "linear" }, { f: 10, v: [10, 0, 0], e: "linear" }] });
  // at frame 5 the in-between is x = 5; the pose has been moved to x = 7, y = 1
  c.pos = [7, 1, 0];
  ok(tweenPose(s, c, ["pos", "rot"], 5, "push", 0.5).join() === "pos", "only keyed properties change");
  ok(Math.abs(c.pos[0] - 8) < 1e-9 && Math.abs(c.pos[1] - 1.5) < 1e-9, `pushed away from the in-between (${c.pos})`);
  tweenPose(s, c, ["pos"], 5, "relax", 1);
  ok(Math.abs(c.pos[0] - 5) < 1e-9 && Math.abs(c.pos[1]) < 1e-9, `relaxed all the way: the in-between (${c.pos})`);
  tweenPose(s, c, ["pos"], 5, "breakdown", 0.25);
  ok(Math.abs(c.pos[0] - 2.5) < 1e-9, `a breakdown a quarter of the way (${c.pos})`);
  ok(!tweenPose(s, c, ["pos"], 12, "push", 0.5).length, "past the last key: nothing to work against");
});

// ------------------------------------------------------------ stage 9: Cryptomatte, AOV passes, subsurface scattering

const mm3hex = (n: string) => mm3(n).toString(16).padStart(8, "0");
const bitsHex = (n: string) => cryptoBits(n).toString(16).padStart(8, "0");

test("3D Cryptomatte: MurmurHash3 ids, ranked coverage layers by object / material / asset, an EXR that reads back", () => {
  ok(mm3("") === 0 && mm3("hello") === 0x248bfa47 && mm3("The quick brown fox jumps over the lazy dog") === 0x2e4ff723, "MurmurHash3 x86 32 matches the reference values");
  ok(Number.isFinite(cryptoFloat("hello")) && Math.abs(cryptoFloat("hello")) > 1e-30, "ids are normal floats");
  const s = newScene("cr", { cube: "Cube", light: "Light", camera: "Camera" });
  const a = s.objs.find((o) => o.mesh)!;
  a.name = "A";
  const b = structuredClone(a);
  b.id = "obj-b";
  b.name = "B";
  b.parent = a.id;
  const c = structuredClone(a);
  c.id = "obj-c";
  c.name = "C";
  c.mat = { ...c.mat!, color: "#ff0000" };
  s.objs.push(b, c);
  ok(matKey(a) === matKey(b) && matKey(a) !== matKey(c), "the same look: the same material matte");
  c.mat!.name = "Red paint";
  ok(matKey(c) === "Red paint", "a named material goes by its name");
  ok(assetOf(s, b) === a && cryptoName(s, b, "asset") === "A", "the asset: the top of the parenting tree");
  ok([...matteMembers(s, [b.id], "material")].sort().join() === [a.id, b.id].sort().join(), "material matte: everything sharing the material");
  ok([...matteMembers(s, [b.id], "asset")].sort().join() === [a.id, b.id].sort().join(), "asset matte: the parent and its children");
  // a 2×1 picture at 2× sub-samples: pixel 0 all A; pixel 1: B 2/4, C 1/4, nothing 1/4 (rows from the bottom)
  const ids = { data: new Uint16Array([1, 1, 2, 3, 1, 1, 2, 0]), ss: 2, objs: [a.id, b.id, c.id] };
  const { layers, manifest } = cryptoLayers(s, ids, 2, 1, "object");
  ok(layers.length === 3 && manifest.A === bitsHex("A"), `three layers, the manifest names the ids (${manifest.A})`);
  const L = layers[0];
  ok(L[0] === cryptoFloat("A") && L[1] === 1 && L[3] === 0, "pixel 0: A over all of it");
  ok(L[4] === cryptoFloat("B") && Math.abs(L[5] - 0.5) < 1e-6 && L[6] === cryptoFloat("C") && Math.abs(L[7] - 0.25) < 1e-6, "pixel 1: B then C, ranked by coverage");
  const lm = cryptoLayers(s, ids, 2, 1, "material").layers[0];
  ok(lm[4] === cryptoFloat(matKey(a)) && Math.abs(lm[5] - 0.5) < 1e-6 && lm[6] === cryptoFloat("Red paint"), "material layer: by material name");
  const la = cryptoLayers(s, ids, 2, 1, "asset").layers[0];
  ok(la[4] === cryptoFloat("A") && Math.abs(la[5] - 0.5) < 1e-6, "asset layer: B counts as A");
  // the whole file
  const cv = document.createElement("canvas");
  cv.width = 2;
  cv.height = 1;
  const g = cv.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 1, 1);
  g.fillStyle = "#bcbcbc";
  g.fillRect(1, 0, 1, 1);
  const file = readExr(cryptoExr(s, ids, cv));
  ok(file.w === 2 && file.h === 1, "size");
  ok(Math.abs(file.channels.R[0] - 1) < 1e-6 && Math.abs(file.channels.G[1] - 0.5029) < 0.003, `the picture in linear light (${file.channels.G[1].toFixed(4)})`);
  ok(file.channels["CryptoObject00.R"][1] === cryptoFloat("B") && file.channels["CryptoMaterial00.R"][0] === cryptoFloat(matKey(a)) && !!file.channels["CryptoAsset02.A"], "the crypto channels by name");
  const key = mm3hex("CryptoObject").slice(0, 7);
  ok(file.attrs[`cryptomatte/${key}/name`] === "CryptoObject" && file.attrs[`cryptomatte/${key}/hash`] === "MurmurHash3_32", "the layer's metadata, keyed as the standard has it");
  ok(JSON.parse(file.attrs[`cryptomatte/${key}/manifest`]).C === bitsHex("C"), "the manifest");
  // writing channels out of order: they are sorted
  const raw = readExr(writeExr(1, 2, [{ name: "Z", data: new Float32Array([5, 6]) }, { name: "A", data: new Float32Array([1, 2]) }]));
  ok(raw.channels.Z[1] === 6 && raw.channels.A[0] === 1, "a plain EXR reads back");
});

test("3D render passes: AOV values per material, the Cryptomatte EXR of a render, a mask by material", async () => {
  const s = newScene("aov", { cube: "Cube", light: "Light", camera: "Camera" });
  s.render.w = 64;
  s.render.h = 48;
  const cube = s.objs.find((o) => o.mesh)!;
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [0, 0, 6];
  cam.rot = [0, 0, 0];
  cube.mat!.aov = { wet: "#ff8000" };
  s.render.aovs = ["wet", " wet ", "dry"];
  s.render.passes = { crypto: true };
  const res = await renderStill(s, { cancel: false });
  const wet = res.passes.aov_wet!,
    dry = res.passes.aov_dry!;
  ok(!!wet && !!dry && Object.keys(res.passes).length === 2, `a picture per AOV name (${Object.keys(res.passes)})`);
  const mid = pxAt(wet, 32, 24),
    corner = pxAt(wet, 1, 1);
  ok(mid[0] === 255 && Math.abs(mid[1] - 128) <= 1 && mid[2] === 0 && corner[3] === 0, `the cube in its value, nothing elsewhere (${mid}, ${corner})`);
  ok(pxAt(dry, 32, 24)[0] === 0 && pxAt(dry, 32, 24)[3] === 255, "no value: black");
  ok(!!res.exr, "the EXR came with the render");
  const f = readExr(res.exr!);
  const i = 24 * 64 + 32;
  ok(f.channels["CryptoObject00.R"][i] === cryptoFloat(cube.name) && f.channels["CryptoObject00.G"][i] === 1, "the cube's id over the middle, fully");
  ok(f.channels["CryptoObject00.G"][0] === 0, "nothing in the corner");
  ok(Math.abs(f.channels["wet.G"][i] - 0.2158) < 0.01, `the AOV in the EXR, linear (${f.channels["wet.G"][i].toFixed(4)})`);
  // the compositor's mask by material, with two targets (Shift-picked)
  const other = structuredClone(cube);
  other.id = "obj-other";
  other.name = "Other";
  other.pos = [2.4, 0, 0];
  s.objs.push(other);
  const N = (t: string) => newCompNode(t, 0, 0);
  const idm = N("idmask"),
    out = N("composite");
  idm.p.mode = "material";
  idm.p.target = cube.id;
  s.render.passes = {};
  s.render.aovs = [];
  s.comp = { use: true, graph: linkG([idm, out], [[0, "mask", 1, "img"]]) };
  const m1 = await renderStill(s, { cancel: false });
  const px = (x: number) => pxAt(m1.image, x, 24)[0];
  let ox = -1;
  for (let x = 63; x >= 0 && ox < 0; x--) if (idAt(m1.inputs!, (x + 0.5) / 64, 0.5) === other.id) ox = x;
  ok(ox > 34, `the other cube is in the shot (x ${ox})`);
  ok(px(32) > 240, "the cube in the matte");
  ok(px(ox) > 240, "the other cube shares the material: in it too");
  other.mat!.color = "#00ff00";
  const m2 = await renderStill(s, { cancel: false });
  ok(pxAt(m2.image, 32, 24)[0] > 240 && pxAt(m2.image, ox, 24)[0] < 15, "a different material: out of it");
  idm.p.mode = "object";
  idm.p.target = `${cube.id},${other.id}`;
  const m3 = await renderStill(s, { cancel: false });
  ok(pxAt(m3.image, 32, 24)[0] > 240 && pxAt(m3.image, ox, 24)[0] > 240, "two objects picked: both in the mask");
  ok(compNeeds(linkG([N("aov"), N("composite")], [[0, "img", 1, "img"]])).size === 0, "an AOV node with no name needs nothing");
});

test("3D subsurface scattering: light wraps past the shadow line in the scattering colour; the path tracer's stand-in", async () => {
  const { s, ball } = litBall();
  const job = { cancel: false };
  const sum = (c: HTMLCanvasElement) => {
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let r = 0,
      g = 0;
    for (let i = 0; i < d.length; i += 4) (r += d[i]), (g += d[i + 1]);
    return { r, g };
  };
  const plain = sum((await renderStill(s, job)).image);
  ball.mat!.sss = 1;
  ball.mat!.sssColor = "#ff2000";
  ball.mat!.sssRadius = 0.2;
  const sss = sum((await renderStill(s, job)).image);
  ok(sss.r > plain.r * 1.08, `more light comes out (red ${plain.r} → ${sss.r})`);
  ok(sss.r - plain.r > (sss.g - plain.g) * 3, `in the scattering colour (red +${sss.r - plain.r}, green +${sss.g - plain.g})`);
  // the path tracer's stand-in, and putting the material back
  const r = new THREE3.MeshPhysicalMaterial({ roughness: 0.2 });
  applySss(r, ball.mat!);
  const sc = new THREE3.Scene();
  sc.add(new THREE3.Mesh(new THREE3.BoxGeometry(), r));
  const undo = sssForTracing(sc);
  ok(r.transmission > 0.85 && r.roughness >= 0.69 && Math.abs(r.attenuationDistance - 0.4) < 1e-9, `traced as a rough see-through medium (${r.transmission}, ${r.roughness}, ${r.attenuationDistance})`);
  ok(r.attenuationColor.r > r.attenuationColor.g * 2, "soaking up light in the scattering colour");
  undo();
  ok(r.transmission === 0 && r.roughness === 0.2 && r.attenuationDistance === Infinity, "put back after");
  applySss(r, { ...ball.mat!, sss: 0 });
  ok(!(r.userData as { sss?: unknown }).sss, "off: nothing for the tracer");
});

// ------------------------------------------------------------ stage 9: HDR through the whole frame

test("3D HDR compositing: the light above white comes through motion blur, light linking, screen effects and outlines", async () => {
  const { s, cube } = renderScene();
  cube.mat = { ...defaultMat("#000000"), emissive: "#ffffff", emit: 4 };
  const N = (t: string) => newCompNode(t, 0, 0);
  s.comp = { use: true, linear: true, graph: linkG([N("render"), N("composite")], [[0, "img", 1, "img"]]) };
  const at = (hdr: Float32Array, x: number, y: number) => hdr[((64 - 1 - y) * 96 + x) * 4];
  const check = async (what: string) => {
    const res = await renderStill(s, { cancel: false });
    const hdr = res.inputs?.hdr;
    ok(!!hdr && at(hdr, 48, 32) > 3.5, `${what}: the HDR came through (${hdr ? at(hdr, 48, 32).toFixed(2) : "none"})`);
    return res;
  };
  s.render.mblur = true;
  s.render.mbSteps = 3;
  await check("motion blur");
  s.render.mblur = false;
  const sun = lightObj("Sun", "sun");
  sun.light!.link = { mode: "only", ids: [cube.id] };
  s.objs.push(sun);
  await check("light linking");
  s.objs.pop();
  s.render.fx = { ...defaultFx(), ao: true, contact: true };
  await check("screen effects");
  s.render.fx = undefined;
  // outlines: dark in the picture, and so in its light
  s.render.lines = { ...defaultLines(), width: 3 };
  const res = await check("outlines");
  const row = Array.from({ length: 96 }, (_, x) => lum(res.image, x, 32)[0]);
  const edge = row.findIndex((v, x) => x > 0 && row[x + 3] > 200 && v < 60);
  ok(edge > 0, `an outline at the cube's edge (x ${edge})`);
  ok(at(res.inputs!.hdr!, edge, 32) < 0.3, `its light dark too (${at(res.inputs!.hdr!, edge, 32).toFixed(3)})`);
  s.render.lines = undefined;
  // the fold in numbers: half as bright on screen, half the light; a new colour where there was none; the alpha follows
  const hdr = new Float32Array([8, 8, 8, 1, 0, 0, 0, 0]);
  foldPixels(hdr, [255, 255, 255, 255, 0, 0, 0, 0], [186, 186, 186, 255, 255, 0, 0, 128], 2, 1);
  ok(Math.abs(hdr[0] - 8 * 0.491) < 0.05 && Math.abs(hdr[4] - 128 / 255) < 1e-3 && hdr[5] === 0 && Math.abs(hdr[7] - 128 / 255) < 1e-6, `folded (${[...hdr].map((v) => v.toFixed(3))})`);
});

test("3D traced smoke: blocks split fine where the smoke changes, stay whole where it is even, keep its mass, fit the budget", () => {
  const n = 64;
  const data = new Uint8Array(n * n * n * 2);
  let mass = 0;
  for (let z = 0; z < n; z++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const r = Math.hypot(x + 0.5 - 32, y + 0.5 - 32, z + 0.5 - 32);
        const d = r < 20 ? 200 : 0;
        data[((z * n + y) * n + x) * 2] = d;
        mass += d / 255;
      }
  const leaves = smokeLeaves(data, n, n, n);
  const size = (L: SmokeLeaf) => (L.x1 - L.x0) * (L.y1 - L.y0) * (L.z1 - L.z0);
  const m = leaves.reduce((a, L) => a + L.den * size(L), 0);
  ok(Math.abs(m - mass) / mass < 1e-6, `the smoke's mass kept (${m.toFixed(1)} of ${mass.toFixed(1)})`);
  ok(leaves.some((L) => size(L) === 1) && leaves.some((L) => size(L) >= 512), `single voxels at the edge, big blocks inside (${Math.min(...leaves.map(size))}…${Math.max(...leaves.map(size))})`);
  ok(leaves.length < 30000 && leaves.length > 1000, `far fewer blocks than voxels (${leaves.length} for ${Math.round((4 / 3) * Math.PI * 20 ** 3)} filled)`);
  // noise everywhere: the evenness loosens until the blocks fit
  const noise = new Uint8Array(n * n * n * 2);
  for (let i = 0; i < noise.length; i += 2) noise[i] = 60 + ((i * 7919) % 97);
  const few = smokeLeaves(noise, n, n, n, 800);
  ok(few.length > 0 && few.length <= 801, `within the budget (${few.length})`);
  ok(!smokeLeaves(new Uint8Array(8 * 8 * 8 * 2), 8, 8, 8).length, "no smoke, no blocks");
});

// ------------------------------------------------------------ stage 9: binary USD and Alembic

test("3D import: binary USD (usdc, usdz) and Alembic written by Blender land where Blender had them, moving over the frames", async () => {
  // Blender's own world positions (Z up) of a moving box and a waving sheet under a scaled parent, frames 1, 3, 5
  const ref = (await (await fetch("/tests/fixtures/usd/ref.json")).json()) as Record<string, number[][]>;
  const yUp = (p: number[]) => [p[0], p[2], -p[1]];
  const near = (pts: number[], want: number[][]) =>
    want.every((w) => {
      const q = yUp(w);
      for (let i = 0; i < pts.length; i += 3) if (Math.hypot(pts[i] - q[0], pts[i + 1] - q[1], pts[i + 2] - q[2]) < 1e-3) return true;
      return false;
    });
  const { importModel } = await import("../../src/scene3d/io");
  const uvs: Record<string, string> = {};
  for (const file of ["anim.usdc", "anim.usdz", "anim.abc"]) {
    const { objs } = await importModel(`/tests/fixtures/usd/${file}`, 24);
    const box = objs.find((o) => o.name === "Box"),
      sheet = objs.find((o) => o.name === "Sheet");
    ok(objs.length === 2 && !!box && !!sheet, `${file}: two meshes, named after their objects (${objs.map((o) => o.name)})`);
    if (!box || !sheet) continue;
    ok(box.mesh!.f.length === 6 && sheet.mesh!.f.length === 24, `${file}: their polygons`);
    ok(near(box.mesh!.v, ref["Box@1"]) && near(sheet.mesh!.v, ref["Sheet@1"]), `${file}: in place at frame 1`);
    ok(box.cache?.pts.length === 5 && sheet.cache?.pts.length === 5 && box.cache.start === 1, `${file}: five frames cached (${box.cache?.pts.length}, ${sheet.cache?.pts.length})`);
    ok(!!box.cache && near(box.cache.pts[2], ref["Box@3"]) && near(box.cache.pts[4], ref["Box@5"]), `${file}: the box moves as in Blender`);
    ok(!!sheet.cache && near(sheet.cache.pts[2], ref["Sheet@3"]) && near(sheet.cache.pts[4], ref["Sheet@5"]), `${file}: the sheet waves as in Blender`);
    // faces wound outward: each of the box's faces looks away from its middle
    const v = box.mesh!.v;
    const mid = [0, 1, 2].map((a) => v.filter((_, i) => i % 3 === a).reduce((x, y) => x + y, 0) / 8);
    const out = box.mesh!.f.every((f) => {
      const p = (k: number) => new THREE3.Vector3(v[f[k] * 3], v[f[k] * 3 + 1], v[f[k] * 3 + 2]);
      const n = p(1).sub(p(0)).cross(p(2).sub(p(0)));
      const c = f.reduce((a, k) => a.add(p(f.indexOf(k))), new THREE3.Vector3()).multiplyScalar(1 / f.length);
      return n.dot(c.sub(new THREE3.Vector3(...mid))) > 0;
    });
    ok(out, `${file}: faces wound outward`);
    ok(box.mesh!.uv?.length === 6 && box.mesh!.uv.every((u, i) => u.length === box.mesh!.f[i].length * 2), `${file}: UVs per corner`);
    uvs[file] = JSON.stringify(box.mesh!.uv!.map((u) => u.map((x) => +x.toFixed(4))));
  }
  ok(uvs["anim.usdc"] === uvs["anim.abc"], "the same UVs from USD and Alembic");
  // the reader's parts: LZ4 inside, integers packed, a usdz's layer found
  const st = readUsdcStage(new Uint8Array(await (await fetch("/tests/fixtures/usd/anim.usdc")).arrayBuffer()));
  ok(st.up === "Z" && st.tcps === 24 && st.roots[0].name === "root", `the stage: Z up, 24 codes a second (${st.up}, ${st.tcps})`);
  const zip = new Uint8Array(await (await fetch("/tests/fixtures/usd/anim.usdz")).arrayBuffer());
  ok(new TextDecoder().decode(usdzLayer(zip)!.subarray(0, 8)) === "PXR-USDC", "the layer inside the usdz");
});

// ------------------------------------------------------------ stage 10: exchange, part 2

/** A picture's middle pixel (a data URL). */
async function pixelOf(url: string): Promise<number[]> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext("2d")!;
  g.drawImage(img, 0, 0);
  return Array.from(g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data);
}

test("3D import: a USD scene put together from its files (references, a payload, variants), with materials, subsets, blend shapes and a camera", async () => {
  const { importModel } = await import("../../src/scene3d/io");
  const ref = (await (await fetch("/tests/fixtures/usd2/ref.json")).json()) as Record<string, { pts: number[][]; mat: string; subsets: string[][] }> & Record<string, unknown>;
  const { objs, clips } = await importModel("/tests/fixtures/usd2/main.usda", 24);
  const meshes = objs.filter((o) => o.kind === "mesh");
  const has = (o: (typeof objs)[0], pts: number[][]) => pts.every((p) => { for (let i = 0; i < o.mesh!.v.length; i += 3) if (Math.hypot(o.mesh!.v[i] - p[0], o.mesh!.v[i + 1] - p[1], o.mesh!.v[i + 2] - p[2]) < 1e-4) return true; return false; });
  for (const k of ["/World/Chair1/Body/Seat", "/World/Chair2/Body/Seat", "/World/Rig/Face"]) {
    const r = ref[k] as { pts: number[][] };
    ok(meshes.some((o) => o.mesh!.v.length === r.pts.length * 3 && has(o, r.pts)), `${k}: where USD puts it (the variant chosen in the scene, the referencing prim's moves)`);
  }
  const seats = meshes.filter((o) => o.name === "Body");
  ok(seats.length === 2, `the chair twice: by file, and by a reference inside the scene (${meshes.map((o) => o.name)})`);
  const red = seats[0].mat!;
  ok(red.name === "Red" && !!red.map && Math.abs(red.metal - 0.3) < 1e-6 && red.rough === 1 && !!red.roughMap, `the chair's material: a picture, roughness from a picture, metalness (${red.name}, ${red.metal}, ${red.rough})`);
  const px = await pixelOf(red.map!);
  ok(px[0] > 240 && px[1] < 10, `the colour picture beside the referenced file (${px})`);
  const rp = await pixelOf(red.roughMap!);
  ok(Math.abs(rp[1] - 153) <= 4, `roughness was the picture's red: it is in green now (${rp})`);
  // the payload's mesh, split by its material subsets
  const top = meshes.find((o) => o.name === "Shade.top"),
    bottom = meshes.find((o) => o.name === "Shade.bottom");
  ok(!!top && !!bottom && top.mesh!.f.length === 1 && bottom.mesh!.f.length === 1, `the lamp's two subsets as two objects (${meshes.map((o) => o.name)})`);
  ok(!!top && top.mat!.name === "Gold" && top.mat!.metal === 1 && top.mat!.color === `#${new THREE3.Color(1, 0.8, 0).getHexString()}`, `gold on top (${top?.mat?.color})`);
  ok(!!bottom && bottom.mat!.name === "Glass" && Math.abs(bottom.mat!.opacity - 0.4) < 1e-6 && Math.abs(bottom.mat!.ior - 1.5) < 1e-6, "glass below");
  ok(!!top && has(top, [[0, 2, 0], [1, 3, 0]]), "the payload's prim placed by the prim that loads it");
  // the face's blend shape, weighed over time by the skeleton's animation
  const face = meshes.find((o) => o.name === "Face")!;
  const smile = face.shapes?.[0];
  ok(!!smile && smile.name === "Smile" && smile.value === 0, `a shape key from the blend shape (${face.shapes?.map((k) => k.name)})`);
  const d = face.mesh!.sk![smile!.id];
  ok(Math.abs(d[6 * 3 + 1] - 0.5) < 1e-6 && Math.abs(d[7 * 3 + 1] - 0.5) < 1e-6 && d.filter((x) => x !== 0).length === 2, "its offsets on the two points it names");
  const sc = clips.find((c) => c.name === "Shapes");
  const st = sc?.tracks.find((tr) => tr.prop === `shape.${smile!.id}`);
  ok(!!st && st.keys.length === 2 && st.keys[0].v[0] === 0 && st.keys[1].f === 4 && st.keys[1].v[0] === 1, "its weight keyed from 0 to 1 over the frames");
  // the camera: its lens and its move
  const cam = objs.find((o) => o.kind === "camera")!;
  ok(!!cam && Math.abs(cam.cam!.fov - (2 * Math.atan(12 / 35) * 180) / Math.PI) < 1e-6 && Math.abs(cam.cam!.near - 0.1) < 1e-6, `the camera's lens (${cam?.cam?.fov})`);
  const c1 = ref["cam@1"] as unknown as number[];
  ok(Math.hypot(cam.pos[0] - c1[0], cam.pos[1] - c1[1], cam.pos[2] - c1[2]) < 1e-6 && Math.abs(cam.rot[1] - 30) < 1e-6, `where it starts, turned (${cam.pos}, ${cam.rot})`);
  const cc = clips.find((c) => c.name === "Cam");
  const pk = cc?.tracks.find((tr) => tr.prop === "pos");
  ok(!!pk && pk.keys.length === 5 && Math.abs(pk.keys[4].v[0] - 4) < 1e-6, "its move as keys, a frame each");
  // a package: the layer and its pictures inside, the variant as the file chose it
  const z = await importModel("/tests/fixtures/usd2/chair.usdz", 24);
  const zs = z.objs.find((o) => o.name === "Body");
  ok(!!zs && !!zs.mat?.map && Math.max(...zs.mesh!.v.map(Math.abs)) === 0.25, `from a .usdz: the picture inside it, the small chair (${zs && Math.max(...zs.mesh!.v.map(Math.abs))})`);
  // Blender's own exports: its material and its shape key (USD), the shape key (FBX)
  const b = await importModel("/tests/fixtures/usd2/blender.usdz", 24);
  const box = b.objs.find((o) => o.kind === "mesh")!;
  ok(!!box.mat?.map && Math.abs(box.mat.rough - 0.35) < 1e-3 && Math.abs(box.mat.metal - 0.6) < 1e-3, `Blender's USD material (${box.mat?.name}, ${box.mat?.rough}, ${box.mat?.metal}, ${!!box.mat?.map})`);
  const lift = box.shapes?.find((k) => k.name === "Lift");
  const ld = lift && box.mesh!.sk![lift.id];
  ok(!!ld && ld.filter((x) => Math.abs(x - 1) < 1e-6).length === 4, `Blender's shape key as a blend shape, lifting the top (${box.shapes?.map((k) => k.name)})`);
  const f = await importModel("/tests/fixtures/usd2/blender.fbx", 24);
  const fbox = f.objs.find((o) => o.kind === "mesh")!;
  const fl = fbox.shapes?.find((k) => k.name === "Lift");
  ok(!!fl && Math.abs(fl.value - 0.25) < 1e-3, `the FBX's shape key, at its value (${fbox.shapes?.map((k) => `${k.name}=${k.value}`)})`);
});

/** Hands a file to the test runner (written out with TEST_DUMP=<folder>, for other programs to check). */
function dumpFile(name: string, bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  console.info("__dump__", name, btoa(s));
}

/** Files in memory for the USD composer. */
const memFiles = (m: Map<string, Uint8Array>) => ({
  bytes: async (key: string) => {
    const h = key.indexOf("#");
    if (h < 0) return m.get(key) ?? null;
    return zipEntries(m.get(key.slice(0, h)) ?? new Uint8Array()).get(key.slice(h + 1)) ?? null;
  },
});

test("3D export: the scene as USD (text, binary, a .usdz with its pictures) reads back as it was; the cache as binary USD and Alembic", async () => {
  const s = newScene("Exp", { cube: "Box", light: "L", camera: "K" });
  const box = s.objs[0];
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ff0000";
  g.fillRect(0, 0, 4, 4);
  box.mat = { ...defaultMat(), name: "Paint", map: c.toDataURL(), rough: 0.4, metal: 0.2 };
  const n = vcount(box.mesh!);
  box.shapes = [{ id: "k1", name: "Up", value: 0.5, min: 0, max: 1 }];
  box.mesh!.sk = { k1: Array.from({ length: n * 3 }, (_, i) => (i % 3 === 1 && box.mesh!.v[i] > 0 ? 1 : 0)) };
  const tr: Track = { obj: box.id, prop: "pos", keys: [] };
  setKey(tr, 1, [0, 0, 0], "linear");
  setKey(tr, 5, [4, 0, 0], "linear");
  s.tracks = [tr];
  s.start = 1;
  s.end = 5;
  const kid = meshObj("Kid", primitiveMesh("cube"));
  kid.parent = box.id;
  kid.pos = [0, 3, 0];
  kid.scl = [0.5, 0.5, 0.5];
  s.objs.push(kid);
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [1, 2, 9];
  cam.rot = [-10, 20, 0];
  cam.cam!.fov = 40;
  const { layer, pictures } = await sceneUsd(s, null, "textures");
  ok(pictures.length === 1 && pictures[0][0] === "textures/Paint_basecolor.png", `the colour picture goes with it (${pictures.map((p) => p[0])})`);
  const text = usdaText(layer),
    bin = usdcBytes(layer),
    zip = usdzBytes([["Exp.usdc", bin], ...pictures]);
  ok(new TextDecoder().decode(bin.subarray(0, 8)) === "PXR-USDC" && text.startsWith("#usda 1.0"), "a binary layer and a text one");
  dumpFile("exp.usda", new TextEncoder().encode(text));
  dumpFile("exp.usdc", bin);
  dumpFile("exp.usdz", zip);
  for (const [rel, b] of pictures) dumpFile(rel.replace("/", "_"), b);
  const files = new Map<string, Uint8Array>([["m/exp.usdz", zip], ["m/exp.usdc", bin], ["m/exp.usda", new TextEncoder().encode(text)], ...pictures.map(([r, b]) => [`m/${r}`, b] as [string, Uint8Array])]);
  for (const name of ["m/exp.usdz", "m/exp.usdc", "m/exp.usda"]) {
    const back = await importUsd(name, s.fps, memFiles(files));
    const bb = back.objs.find((o) => o.name === "Box"),
      bk = back.objs.find((o) => o.name === "Kid"),
      bc = back.objs.find((o) => o.kind === "camera");
    ok(!!bb && !!bk && !!bc, `${name}: the box, its child and the camera (${back.objs.map((o) => o.name)})`);
    if (!bb || !bk || !bc) continue;
    ok(bb.cache?.pts.length === 5 && Math.abs(bb.cache.pts[4][0] - bb.cache.pts[0][0] - 4) < 1e-5, `${name}: the box moves 4 m over the frames`);
    const kx = bk.cache?.pts[4] ?? bk.mesh!.v;
    const mid = [0, 1, 2].map((a) => kx.filter((_, i) => i % 3 === a).reduce((p, q) => p + q, 0) / (kx.length / 3));
    ok(Math.hypot(mid[0] - 4, mid[1] - 3, mid[2]) < 1e-4 && Math.abs(Math.max(...kx.filter((_, i) => i % 3 === 1)) - mid[1] - 0.5) < 1e-4, `${name}: the child rides along, at its half size (${mid.map((x) => x.toFixed(3))})`);
    const up = bb.shapes?.find((k) => k.name === "Up");
    ok(!!up && Math.abs(up.value - 0.5) < 1e-6 && bb.mesh!.sk![up.id].filter((x) => x === 1).length === 4, `${name}: the shape key as a blend shape, at its value (${bb.shapes?.map((k) => `${k.name}=${k.value}`)})`);
    ok(bb.mat?.name === "Paint" && Math.abs(bb.mat.rough - 0.4) < 1e-6 && Math.abs(bb.mat.metal - 0.2) < 1e-6 && !!bb.mat.map, `${name}: its material (${bb.mat?.name}, ${bb.mat?.rough}, ${bb.mat?.metal})`);
    if (bb.mat?.map) {
      const px = await pixelOf(bb.mat.map);
      ok(Math.abs(px[0] - Math.round(255 * new THREE3.Color(defaultMat().color).convertLinearToSRGB().r)) <= 2 && px[1] < 5, `${name}: the picture found, the colour's tint in it (${px})`);
    }
    ok(Math.abs(bc.cam!.fov - 40) < 1e-4 && Math.hypot(bc.pos[0] - 1, bc.pos[1] - 2, bc.pos[2] - 9) < 1e-6 && Math.abs(bc.rot[1] - 20) < 1e-4, `${name}: the camera's lens and place (${bc.cam!.fov}, ${bc.rot})`);
    ok(bb.smooth === 0, `${name}: the box stays flat, by its normals (${bb.smooth})`);
  }
  // the vertex cache, binary USD and Alembic
  const baked = await bakeFrames(s, null, 1, 5);
  const cu = usdcBytes(cacheLayer(s, baked, 1, 5));
  const ca = abcBytes(s, baked, 1, 5);
  dumpFile("cache.usdc", cu);
  dumpFile("cache.abc", ca);
  const fromUsd = (await importUsd("m/c.usdc", s.fps, memFiles(new Map([["m/c.usdc", cu]])))).objs;
  const fromAbc = readAbc(ca, s.fps, 1);
  for (const [k, list] of [["usdc", fromUsd], ["abc", fromAbc]] as const) {
    const o = list.find((x) => x.name === "Box");
    ok(list.length === baked.length && !!o && o.cache?.pts.length === 5, `${k}: every mesh, five frames (${list.map((x) => x.name)})`);
    if (!o?.cache) continue;
    const want = baked.find((b) => b.o.name === "Box")!.frames;
    const err = Math.max(...want.map((w, i) => Math.max(...w.m.v.map((x, j) => Math.abs(x - o.cache!.pts[i][j])))));
    ok(err < 1e-5, `${k}: the points at each frame (off by ${err})`);
    ok(o.mesh!.f.length === box.mesh!.f.length && o.mesh!.f.every((f, i) => f.join() === want[0].m.f[i].join()), `${k}: the polygons, wound as they were`);
    ok(!!o.mesh!.uv && o.mesh!.uv.every((u, i) => u.every((x, j) => Math.abs(x - want[0].m.uv![i][j]) < 1e-6)), `${k}: the UVs`);
    ok(o.smooth === 0, `${k}: flat by its normals (${o.smooth})`);
  }
});

test("3D import: Alembic from Blender — the smoothing its normals show, a moving camera with its lens, hair curves as strands", async () => {
  const { importModel } = await import("../../src/scene3d/io");
  const ref = (await (await fetch("/tests/fixtures/usd2/more.json")).json()) as { cam1: number[]; cam5: number[]; vfov: number; strands: number[][] };
  const yUp = (p: number[]) => [p[0], p[2], -p[1]];
  const { objs, clips } = await importModel("/tests/fixtures/usd2/more.abc", 24);
  const can = objs.find((o) => o.name === "Can");
  ok(!!can && can.smooth! > 22.5 && can.smooth! < 90, `the can: smooth round its side (22.5° between faces), sharp at its caps (90°): ${can?.smooth}`);
  const cam = objs.find((o) => o.kind === "camera");
  ok(!!cam && cam.name === "Shot" && Math.abs(cam.cam!.fov - ref.vfov) < 0.01 && Math.abs(cam.cam!.near - 0.2) < 1e-6 && Math.abs(cam.cam!.far - 300) < 1e-3, `the camera's lens (${cam?.cam?.fov.toFixed(3)} for ${ref.vfov.toFixed(3)})`);
  const c1 = yUp(ref.cam1),
    c5 = yUp(ref.cam5);
  ok(!!cam && Math.hypot(cam.pos[0] - c1[0], cam.pos[1] - c1[1], cam.pos[2] - c1[2]) < 1e-4 && Math.abs(cam.rot[0] - -10) < 1e-3, `where it starts, looking a little down (${cam?.pos}, ${cam?.rot})`);
  const pk = clips.find((c) => c.name === "Shot")?.tracks.find((t) => t.prop === "pos");
  const last = pk?.keys[pk.keys.length - 1];
  ok(!!last && last.f === 4 && Math.hypot(last.v[0] - c5[0], last.v[1] - c5[1], last.v[2] - c5[2]) < 1e-4, "its move as keys");
  const hair = objs.find((o) => o.parts?.[0]?.groom);
  const g = hair?.parts?.[0].groom;
  ok(!!g && hair!.parts![0].count === 3 && g.segs === 3, `three strands of three steps (${hair?.parts?.[0].count}, ${g?.segs})`);
  const want = ref.strands.map(yUp).flat();
  ok(!!g && g.pts.every((x, i) => Math.abs(x - want[i]) < 1e-5), "the strands where Blender had them");
  // the strands are what the hair shows: its rest shape is them
  const rest = hairRest(hair!, hair!.parts![0], new THREE3.Vector3(0, -1, 0));
  ok(rest.n === 3 && rest.segs === 3 && Math.abs(rest.pts[3 * 3 + 1] - want[3 * 3 + 1]) < 1e-6, "the hair grows them as they are");
});

// ------------------------------------------------------------ stage 10: the 3D scene and the video editor

test("3D live clip: rendered once the edits settle, a running render dropped by a new edit, the new one into the same clip", async () => {
  const s = newScene("Live", { cube: "Box", light: "L", camera: "K" });
  s.render.engine = "path";
  s.live = { on: true, clipId: null, fast: true };
  const engines: string[] = [];
  const placed: (string | null)[] = [];
  let cancelled = 0;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const L = new Live(
    {
      render: async (sc, job) => {
        engines.push(sc.render.engine);
        await wait(40);
        if (job.cancel) {
          cancelled++;
          throw new Error("cancelled");
        }
        return `r${engines.length}.webm`;
      },
      place: async (_path, id) => (placed.push(id), id ?? "clip1"),
    },
    () => s,
    20,
  );
  const states: string[] = [];
  L.onState = (st) => states.push(st);
  L.changed();
  L.changed();
  L.changed();
  await wait(120);
  ok(engines.length === 1 && engines[0] === "raster" && s.render.engine === "path", `three quick edits, one render, with the fast engine (${engines})`);
  ok(placed.length === 1 && placed[0] === null && s.live.clipId === "clip1", "a new clip the first time, kept on the scene");
  ok(states.join() === "waiting,rendering,idle", `waiting, rendering, done (${states})`);
  L.changed();
  await wait(35);
  L.changed();
  await wait(160);
  ok(cancelled === 1 && (engines.length as number) === 3, `an edit during a render drops it and renders again (${cancelled}, ${engines.length})`);
  ok((placed.length as number) === 2 && placed[1] === "clip1", `the new render goes into the same clip (${placed})`);
  s.live.on = false;
  L.changed();
  await wait(60);
  ok((engines.length as number) === 3 && L.state === "off", "turned off: no more renders");
});

test("3D into the shot: objects stand on a tracked point, the key light comes from the shot's brightest light", async () => {
  const s = newScene("Shot", { cube: "Box", light: "L", camera: "K" });
  const box = s.objs[0];
  box.pos = [1, 1, 1];
  const kid = meshObj("Kid", primitiveMesh("cube"));
  kid.parent = box.id;
  kid.pos = [0, 3, 0];
  s.objs.push(kid);
  const tr: Track = { obj: box.id, prop: "pos", keys: [] };
  setKey(tr, 1, [1, 1, 1], "linear");
  setKey(tr, 10, [2, 1, 1], "linear");
  s.tracks = [tr];
  standOn(s, [box.id, kid.id], [3, 0.5, -2]);
  // the two together: the box's bottom (y = 0 before) on the point; their middle in x and z there
  const lo = Math.min(...box.mesh!.v.filter((_, i) => i % 3 === 1)) + box.pos[1];
  ok(Math.abs(lo - 0.5) < 1e-9 && Math.abs(box.pos[2] - -2) < 1e-9 && Math.abs(box.pos[0] - 3) < 1e-9, `the bottom on the point (${box.pos})`);
  ok(kid.pos.join() === "0,3,0", "the child rides along");
  ok(Math.abs(tr.keys[1].v[0] - 4) < 1e-9 && Math.abs(tr.keys[0].v[2] - -2) < 1e-9, "its keys move with it");
  // an environment: a dim blue-grey sky with a warm bright patch 60° round and 30° up
  const env = document.createElement("canvas");
  env.width = 1024;
  env.height = 512;
  const g = env.getContext("2d")!;
  g.fillStyle = "#3c4450";
  g.fillRect(0, 0, 1024, 512);
  g.fillStyle = "#ffd8a0";
  g.beginPath();
  g.arc(1024 * (0.5 + 60 / 360), 512 * (0.5 - 30 / 180), 18, 0, Math.PI * 2);
  g.fill();
  const k = keyFromEnv(env);
  const want = [Math.cos(Math.PI / 6) * Math.cos(Math.PI / 3), Math.sin(Math.PI / 6), Math.cos(Math.PI / 6) * Math.sin(Math.PI / 3)];
  const ang = (Math.acos(Math.min(1, k.dir[0] * want[0] + k.dir[1] * want[1] + k.dir[2] * want[2])) * 180) / Math.PI;
  ok(ang < 8, `towards the bright patch (${ang.toFixed(1)}° off)`);
  const c = new THREE3.Color(k.color);
  ok(c.r > 0.95 && c.g < c.r && c.b < c.g, `in its warm colour (${k.color})`);
  ok(k.contrast > 3, `standing out from the sky (${k.contrast.toFixed(1)})`);
  const fill = new THREE3.Color(k.fill);
  ok(fill.b > fill.r, `the fill: the sky's own colour (${k.fill})`);
});

/** A spoken-like sound: harmonics of 120 Hz shaped by two formants; or hiss; or silence. */
function voiceLike(parts: [number, number, number, number][], rate: number, len: number): Float32Array {
  const out = new Float32Array(Math.round(len * rate));
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (const [t0, t1, F1, F2] of parts) {
    for (let i = Math.round(t0 * rate); i < Math.round(t1 * rate); i++) {
      const t = i / rate;
      let v = 0;
      if (F1 < 0) {
        // hiss: noise, its low part taken away
        v = rnd() * 0.3;
      } else
        for (let h = 1; h * 120 < 5000; h++) {
          const f = h * 120;
          const amp = Math.exp(-(((f - F1) / 90) ** 2)) + 0.8 * Math.exp(-(((f - F2) / 140) ** 2)) + 0.01;
          v += 0.08 * amp * Math.sin(2 * Math.PI * f * t + h);
        }
      out[i] = v;
    }
  }
  // the hiss without its lows: a simple difference (a high pass)
  for (let i = out.length - 1; i > 0; i--) if (parts.some(([a, b, F1]) => F1 < 0 && i >= a * rate && i < b * rate)) out[i] = out[i] - out[i - 1];
  return out;
}

test("3D lip sync: the sound's vowels, pauses and hiss become mouth shapes keyed on the face's shape keys", async () => {
  const rate = 48000,
    fps = 25;
  const snd = voiceLike(
    [
      [0.3, 0.6, 800, 1200], // "a"
      [0.66, 0.96, 300, 2300], // "i"
      [1.0, 1.3, 450, 800], // "o"
      [1.36, 1.56, -1, -1], // "s"
    ],
    rate,
    2,
  );
  const m = mouthFrames(snd, rate, fps, 50);
  const top = (f: number) => (["a", "e", "o", "s"] as const).reduce((b, k) => (m[f][k] > m[f][b] ? k : b), "a" as "a" | "e" | "o" | "s");
  ok(m[3].open < 0.02 && m[45].open < 0.02 && m[45].mbp < 0.01, `quiet before and after: the mouth at rest, not pressed shut (${JSON.stringify([m[3], m[45]])})`);
  ok(top(12) === "a" && m[12].open > 0.5, `an open "a" (${JSON.stringify(m[12])})`);
  ok(top(20) === "e", `a spread "i" (${JSON.stringify(m[20])})`);
  ok(top(29) === "o", `a rounded "o" (${JSON.stringify(m[29])})`);
  ok(top(36) === "s" && m[36].open < 0.3, `hiss: teeth together (${JSON.stringify(m[36])})`);
  ok(m[15].mbp > 0.5, `the short pause between sounds closes the lips (${m[15].mbp})`);
  // names: the usual viseme names, single letters, or one open key
  const named = (names: string[]) => names.map((n, i) => ({ id: `k${i}`, name: n, value: 0, min: 0, max: 1 }));
  const vk = visemeKeys(named(["A", "jawOpen", "MBP", "f", "Smile", "viseme_O"]));
  ok(vk.a === "k0" && vk.open === "k1" && vk.mbp === "k2" && vk.fv === "k3" && vk.o === "k5" && !vk.e && Object.values(vk).length === 5, `shape keys found by their names (${JSON.stringify(vk)})`);
  const s = newScene("Face", { cube: "Head", light: "L", camera: "K" });
  const face = s.objs[0];
  face.shapes = named(["viseme_aa", "viseme_E", "viseme_O", "viseme_PP", "viseme_SS"]);
  s.tracks = [];
  const n = keyMouth(s, face, m, 10);
  ok(n === 5, `five shapes keyed (${n})`);
  const val = (name: string, f: number) => evalTrack(s.tracks.find((t) => t.prop === `shape.${face.shapes!.find((k) => k.name === name)!.id}`)!, f)![0];
  ok(val("viseme_aa", 22) > 0.4 && val("viseme_aa", 22) > val("viseme_O", 22), `from frame 10: the "a" at frame 22 (${val("viseme_aa", 22).toFixed(2)})`);
  ok(val("viseme_O", 39) > val("viseme_aa", 39) && val("viseme_PP", 25) > 0.5 && val("viseme_SS", 46) > 0.3, "the others where they are");
  const keys = s.tracks.reduce((a, t) => a + t.keys.length, 0);
  ok(keys < 5 * 50, `keys only where the line bends (${keys} of ${5 * 50})`);
});

// ------------------------------------------------------------ stage 10: render

test("render layers: the front, the back with the front cut out, the front's shadows alone; each see-through with its passes", async () => {
  const s = newScene("Layers", { cube: "Box", light: "Sun", camera: "K" });
  s.render.w = 160;
  s.render.h = 90;
  const box = s.objs.find((o) => o.mesh)!;
  box.pos = [1.5, 0, 1];
  box.mat!.color = "#cc3322";
  const wall = meshObj("Wall", primitiveMesh("plane"));
  wall.rot = [90, 0, 0];
  wall.scl = [12, 1, 12];
  wall.pos = [0, 0, -2];
  wall.mat = { ...box.mat!, color: "#88aa66" };
  s.objs.push(wall);
  const front = newCollection(s, "Front", [box]);
  const back = newCollection(s, "Back", [wall]);
  const sun = s.objs.find((o) => o.kind === "light")!;
  sun.light!.type = "sun";
  sun.light!.shadow = true;
  sun.pos = [8, 0, 6];
  lookAt(sun, [0, 0, 0]);
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [0, 0, 10];
  cam.rot = [0, 0, 0];
  s.cam = cam.id;
  const fg = newLayer(s, "Front");
  fg.colls = [front.id];
  const bg = newLayer(s, "Back");
  bg.colls = [back.id];
  bg.others = "holdout";
  bg.passes = { depth: true };
  const sh = newLayer(s, "Front shadow");
  sh.colls = [front.id];
  sh.shadows = true;
  const off = newLayer(s, "Off");
  off.on = false;
  // the flags each layer's copy of the scene gets
  const cb = layerScene(cloneScene3(s), bg);
  ok(cb.render.transparent && cb.objs.find((o) => o.id === box.id)!.mat!.holdout === true && !cb.objs.find((o) => o.id === wall.id)!.mat!.holdout, "the back: the box cut out");
  ok(!box.mat!.holdout, "(the scene itself untouched)");
  const cs = layerScene(cloneScene3(s), sh);
  ok(cs.objs.find((o) => o.id === box.id)!.castOnly && cs.objs.find((o) => o.id === wall.id)!.catcher && cs.objs.find((o) => o.id === wall.id)!.noCast, "the shadows: the box only casting, the wall only catching");
  ok(inLayer(s, fg, box) && !inLayer(s, fg, wall) && inLayer(s, { ...fg, colls: [] }, wall), "membership by collection (a layer without any: everything)");
  // screen places: the box's middle, the wall far from the box, where the box's shadow falls
  const K = new THREE3.PerspectiveCamera(cam.cam!.fov, 16 / 9, 0.1, 100);
  K.position.set(0, 0, 10);
  K.updateMatrixWorld();
  const at = (p: [number, number, number]) => {
    const v = new THREE3.Vector3(...p).project(K);
    return [Math.round((v.x * 0.5 + 0.5) * 160), Math.round((0.5 - v.y * 0.5) * 90)] as const;
  };
  const boxAt = at([1.5, 0, 1]);
  const farAt = at([-5, 2.2, -2]);
  const r = await renderStill(s, { cancel: false });
  ok(r.layers && Object.keys(r.layers).join() === "Front,Back,Front_shadow", `three layers rendered, the switched off one not (${Object.keys(r.layers ?? {})})`);
  const L = r.layers!;
  const a = (c: HTMLCanvasElement, p: readonly [number, number]) => pxAt(c, p[0], p[1]);
  ok(a(r.image, farAt)[3] === 255 && a(r.image, boxAt)[0] > a(r.image, boxAt)[1], "the picture itself: everything");
  ok(a(L.Front.image, boxAt)[3] > 250 && a(L.Front.image, farAt)[3] === 0, `the front: the box, nothing else (${a(L.Front.image, boxAt)}, ${a(L.Front.image, farAt)})`);
  ok(a(L.Back.image, boxAt)[3] === 0 && a(L.Back.image, farAt)[3] > 250, `the back: the wall with a hole where the box is (${a(L.Back.image, boxAt)}, ${a(L.Back.image, farAt)})`);
  ok(!!L.Back.passes.depth && !L.Front.passes.depth, "the back's own pass");
  // the shadow: where the shadow layer has something, the picture is dark (the wall in the box's shadow)
  const sp = L.Front_shadow.image.getContext("2d")!.getImageData(0, 0, 160, 90).data;
  const mp = r.image.getContext("2d")!.getImageData(0, 0, 160, 90).data;
  let n = 0,
    darkThere = 0;
  for (let i = 0; i < 160 * 90; i++)
    if (sp[i * 4 + 3] > 60) {
      n++;
      if (mp[i * 4 + 1] < 90) darkThere++;
    }
  ok(n > 100 && darkThere > n * 0.9, `the box's shadow alone (${n} pixels, ${darkThere} of them dark in the picture)`);
  ok(a(L.Front_shadow.image, farAt)[3] < 10 && a(L.Front_shadow.image, boxAt)[3] < 10, `see-through around it, the box itself not drawn (${a(L.Front_shadow.image, farAt)}; ${a(L.Front_shadow.image, boxAt)})`);
});

test("AOVs from material nodes: an AOV output node's value worked out over the surface; plain colours for the rest", async () => {
  const s = newScene("Aov", { cube: "Box", light: "Sun", camera: "K" });
  s.render.w = 160;
  s.render.h = 90;
  const box = s.objs.find((o) => o.mesh)!;
  const g = graphFromMat(box.mat!);
  const coord = newNode("coord", 0, 0),
    sep = newNode("sepxyz", 0, 0),
    grad = newNode("aov", 0, 0),
    red = newNode("aov", 0, 0);
  grad.p.name = "grad";
  red.p.name = "red";
  red.p.c = [1, 0, 0];
  g.nodes.push(coord, sep, grad, red);
  g.links.push({ a: coord.id, out: "gen", b: sep.id, in: "v" }, { a: sep.id, out: "x", b: grad.id, in: "v" });
  box.mat!.nodes = g;
  box.mat!.useNodes = true;
  const wall = meshObj("Wall", primitiveMesh("plane"));
  wall.rot = [90, 0, 0];
  wall.scl = [12, 1, 12];
  wall.pos = [0, 0, -3];
  wall.mat = { ...box.mat!, useNodes: false, nodes: undefined, aov: { grad: "#00ff00" } };
  s.objs.push(wall);
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [0, 0, 6];
  cam.rot = [0, 0, 0];
  s.cam = cam.id;
  ok(!compileGraph(g)!.body.includes("nvAovC") && compileGraph(g, "grad")!.body.includes("nvAovC") && !compileGraph(g, "nope"), "the surface's code without the AOVs; each AOV compiled on its own");
  ok(aovNames(s).sort().join() === "grad,red", `the graph's AOV names are passes of the render (${aovNames(s)})`);
  const r = await renderStill(s, { cancel: false });
  const G = r.passes.aov_grad!,
    R = r.passes.aov_red!;
  ok(!!G && !!R, "both passes made");
  // the cube (2 wide at 6 m with the 40° lens) spans about x 61…99 of 160
  const l = pxAt(G, 66, 45)[0],
    m = pxAt(G, 80, 45)[0],
    rr = pxAt(G, 94, 45)[0];
  ok(l < m && m < rr && Math.abs(m - 188) < 14, `left to right across the cube: dark to bright, the middle 0.5 (${l}, ${m}, ${rr})`);
  ok(pxAt(G, 8, 8).join() === "0,255,0,255", `the wall: its plain AOV colour (${pxAt(G, 8, 8)})`);
  ok(pxAt(R, 80, 45).join() === "255,0,0,255" && pxAt(R, 8, 8).join() === "0,0,0,255", `the red AOV: red on the cube, black elsewhere (${pxAt(R, 80, 45)}, ${pxAt(R, 8, 8)})`);
});

test("adaptive sampling: an empty sky stops early, the lit object takes more; the picture as without it", async () => {
  // the noise measure: two pictures that differ only in one tile
  const g = tileGrid(320, 160);
  ok(g.cols === 2 && g.rows === 1, `tiles of about 160 px (${g.cols}×${g.rows})`);
  const a = new Float32Array(320 * 160 * 4).fill(0.5),
    b = a.slice();
  for (let y = 0; y < 160; y++) for (let x = 200; x < 320; x++) b[(y * 320 + x) * 4] += ((x * 7 + y * 13) % 5) * 0.02;
  const nz = tileNoise(a, b, 320, 160, [8, 8], [16, 16], g);
  ok(nz[0] === 0 && nz[1] > 0.005, `a still tile has no noise, a changing one has (${nz.map((x) => x.toFixed(4))})`);
  // a small grainy spot (12 px) in a calm tile: not averaged away over the tile
  const c2 = a.slice();
  for (let y = 64; y < 76; y++) for (let x = 48; x < 60; x++) c2[(y * 320 + x) * 4] += ((x * 7 + y * 13) % 5) * 0.02;
  const spot = tileNoise(a, c2, 320, 160, [8, 8], [16, 16], g);
  ok(spot[0] > 0.005 && spot[1] === 0, `a small spot counts (${spot.map((x) => x.toFixed(4))})`);
  const s = newScene("Adaptive", { cube: "Box", light: "L", camera: "K" });
  s.render.w = 480;
  s.render.h = 320;
  s.render.engine = "path";
  s.render.samples = 64;
  s.render.bounces = 3;
  s.world.color = "#808890";
  const box = s.objs.find((o) => o.mesh)!;
  box.pos = [2.6, -1.3, 0];
  box.scl = [0.8, 0.8, 0.8];
  const cam = s.objs.find((o) => o.kind === "camera")!;
  cam.pos = [0, 0, 8];
  cam.rot = [0, 0, 0];
  s.cam = cam.id;
  const full = await renderStill(s, { cancel: false });
  s.render.adaptive = 0.02;
  s.render.minSamples = 8;
  const ad = await renderStill(s, { cancel: false });
  const sp = ad.spent!;
  ok(!!sp && sp.cols === 3 && sp.rows === 2, `the tiles (${sp?.cols}×${sp?.rows})`);
  const boxTile = 1 * 3 + 2;
  const sky = sp.counts.filter((_, t) => t !== boxTile);
  ok(Math.max(...sky) <= 16, `the sky tiles stopped early (${sp.counts})`);
  ok(sp.counts[boxTile] > 2 * Math.max(...sky), `the tile with the lit box took more (${sp.counts[boxTile]} of ${sp.counts})`);
  // the same picture as the full render (the box's tile a little noisier at most)
  const da = (x0: number, y0: number, x1: number, y1: number) => {
    const p = full.image.getContext("2d")!.getImageData(x0, y0, x1 - x0, y1 - y0).data,
      q = ad.image.getContext("2d")!.getImageData(x0, y0, x1 - x0, y1 - y0).data;
    // the mean colour (each pixel's own noise differs, the colour it gathers towards does not)
    let d = 0;
    for (let c = 0; c < 3; c++) {
      let a = 0;
      for (let i = c; i < p.length; i += 4) a += p[i] - q[i];
      d += Math.abs(a) / (p.length / 4);
    }
    return d / 3;
  };
  const dSky = da(0, 0, 160, 160),
    dBox = da(320, 160, 480, 320);
  ok(dSky < 1 && dBox < 3, `the same picture (off by ${dSky.toFixed(2)} in the sky, ${dBox.toFixed(2)} on the box, of 255; samples ${sp.counts})`);
  // see-through (blended by hand): the same
  s.render.transparent = true;
  const tr = await renderStill(s, { cancel: false });
  const px = pxAt(tr.image, 40, 40),
    bx = pxAt(tr.image, 383, 231);
  ok(px[3] === 0 && bx[3] === 255 && tr.spent!.counts[0] <= 16 && tr.spent!.counts[boxTile] > 16, `see-through: the sky clear and quick, the box solid (${px}; ${bx}; ${tr.spent!.counts})`);
});

test("render queue: scenes rendered in turn; after a crash it goes on from the first frame not on disk", async () => {
  const disk = new Map<string, string>();
  const frames = new Set<string>();
  const rendered: string[] = [];
  let crashAt: string | null = "B:3";
  let crashed: string | null = null;
  const deps = (): QDeps => ({
    read: async (p) => disk.get(p) ?? null,
    write: async (p, s) => void disk.set(p, s),
    render: async (it, s, job, frame) => {
      let done = 0;
      for (let f = s.start; f <= s.end; f++) {
        if (job.cancel) throw new Error("cancelled");
        const key = `${it.name}:${f}`;
        if (frames.has(key)) {
          done++;
          continue;
        }
        if (key === crashAt) {
          // the app goes down here: what is on disk is all that is left
          crashed = disk.get("q.json")!;
          return new Promise<void>(() => {});
        }
        rendered.push(key);
        frames.add(key);
        frame(++done);
      }
    },
  });
  const sc = (name: string, end: number) => {
    const s = newScene(name, { cube: "Box", light: "L", camera: "K" });
    s.start = 1;
    s.end = end;
    return s;
  };
  const q = new RenderQueue(deps(), "q.json");
  await q.load();
  await q.add(sc("A", 2), "anim", "a.nv3d", "A", null);
  await q.add(sc("B", 5), "anim", "b.nv3d", "B", null);
  await q.add(sc("C", 1), "still", "c.nv3d", "c.png", null);
  ok(q.unfinished().length === 3 && JSON.parse(disk.get("q.json")!).length === 3, "three in the queue, written down");
  void q.run();
  for (let i = 0; !crashed && i < 200; i++) await new Promise((r) => setTimeout(r, 5));
  ok(rendered.join() === "A:1,A:2,B:1,B:2", `A, then B up to the crash (${rendered})`);
  // the state on disk at the crash: B running, two frames in
  const at = JSON.parse(crashed!) as QItem[];
  ok(at[0].state === "done" && at[1].state === "running" && at[1].done === 2 && at[2].state === "waiting", `on disk: A done, B running at 2, C waiting (${at.map((x) => `${x.state}:${x.done}`)})`);
  // the next start: from the queue file as the crash left it
  disk.set("q.json", crashed!);
  crashAt = null;
  rendered.length = 0;
  const q2 = new RenderQueue(deps(), "q.json");
  const cut = await q2.load();
  ok(cut.length === 1 && cut[0].name === "B" && q2.unfinished().length === 2, "found: B cut short (and C still to do)");
  await q2.run();
  ok(rendered.join() === "B:3,B:4,B:5,C:1", `B goes on from frame 3, then C (${rendered})`);
  ok(q2.items.every((x) => x.state === "done") && !q2.unfinished().length, "all done");
  // stopping: the item stays, as stopped, and goes on later
  const q3 = new RenderQueue(deps(), "q3.json");
  const d = await q3.add(sc("D", 4), "anim", "d.nv3d", "D", null);
  const run = q3.run();
  q3.stop();
  await run;
  ok(d.state === "stopped" && q3.unfinished().length === 1, `stopped: kept to go on (${d.state})`);
  await q3.move(d.id, 1);
  await q3.remove(d.id);
  ok(!q3.items.length, "removed");
});

test("EXR compression: ZIP and PIZ files read back as written (by our reader and three's EXRLoader), and smaller", async () => {
  const w = 77,
    h = 45;
  const mk = (f: (x: number, y: number) => number) => {
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = f(x, y);
    return d;
  };
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const R = mk((x, y) => x / w + y / h),
    G = mk((x, y) => (x > 30 && x < 50 && y > 10 && y < 30 ? 12.5 : 0.25)),
    B = mk(() => rnd() * 2 - 0.5),
    A = mk((x) => (x < 40 ? 1 : 0));
  const extra = mk((x, y) => ((x * 7 + y * 13) % 11) * 1e-3);
  const chans = [
    { name: "R", data: R },
    { name: "G", data: G },
    { name: "B", data: B },
    { name: "A", data: A },
    { name: "CryptoObject00.R", data: extra },
  ];
  const { EXRLoader } = await import("three/examples/jsm/loaders/EXRLoader.js");
  const sizes: Record<string, number> = {};
  for (const comp of ["none", "zip", "piz"] as const) {
    const file = writeExr(w, h, chans, { note: "hi" }, comp);
    sizes[comp] = file.length;
    {
      const f = readExr(file);
      ok(f.w === w && f.h === h && f.attrs.note === "hi", `${comp}: the header`);
      ok(chans.every((c) => f.channels[c.name].every((v, i) => v === c.data[i])), `${comp}: every value as written`);
    }
    const ld = new EXRLoader().setDataType(THREE3.FloatType);
    const tex = ld.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer) as unknown as { width: number; height: number; data: Float32Array };
    ok(tex.width === w && tex.height === h, `${comp}: EXRLoader reads it (${tex.width}×${tex.height})`);
    let bad = 0;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const k = ((h - 1 - y) * w + x) * 4,
          i = y * w + x;
        if (tex.data[k] !== R[i] || tex.data[k + 1] !== G[i] || tex.data[k + 2] !== B[i] || tex.data[k + 3] !== A[i]) bad++;
      }
    ok(!bad, `${comp}: EXRLoader's values as written (${bad} off)`);
  }
  ok(sizes.zip < sizes.none * 0.8 && sizes.piz < sizes.none * 0.8, `smaller: ${JSON.stringify(sizes)}`);
  // smooth, but of many values (PIZ's 16-bit wavelet), still read back exactly
  const W = 256,
    H = 40;
  const noise = ["R", "G", "B", "A"].map((name, c) => {
    // floats whose low halves run in ramps over the whole 16-bit range
    const u = Uint32Array.from({ length: W * H }, (_, i) => 0x3f800000 + (((i % W) * 61 + Math.floor(i / W) * 23 + c * 9000) & 0xffff));
    return { name, data: new Float32Array(u.buffer) };
  });
  const nf = writeExr(W, H, noise, {}, "piz");
  const nt = new EXRLoader().setDataType(THREE3.FloatType).parse(nf.buffer.slice(nf.byteOffset, nf.byteOffset + nf.byteLength) as ArrayBuffer) as unknown as { data: Float32Array };
  let off = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) if (nt.data[((H - 1 - y) * W + x) * 4 + c] !== noise[c].data[y * W + x]) off++;
  ok(!off && nf.length < W * H * 16, `PIZ of many values: ${off} off, ${nf.length} of ${W * H * 16} bytes`);
  const back = readExr(nf);
  let off2 = 0;
  for (const c of noise) back.channels[c.name].forEach((v, i) => v !== c.data[i] && off2++);
  ok(!off2, `and by our reader (${off2} off)`);
  // other programs' files: half floats, ZIPS and ZIP (three's exporter)
  const { EXRExporter, ZIPS_COMPRESSION, ZIP_COMPRESSION, NO_COMPRESSION } = await import("three/examples/jsm/exporters/EXRExporter.js");
  const rgba = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) (rgba[i * 4] = R[i]), (rgba[i * 4 + 1] = G[i]), (rgba[i * 4 + 2] = B[i]), (rgba[i * 4 + 3] = A[i]);
  const dt = new THREE3.DataTexture(rgba, w, h, THREE3.RGBAFormat, THREE3.FloatType);
  for (const [cname, cv] of [["none", NO_COMPRESSION], ["ZIPS", ZIPS_COMPRESSION], ["ZIP", ZIP_COMPRESSION]] as const)
    for (const half of [true, false]) {
      const bytes = (await new EXRExporter().parse(dt, { type: half ? THREE3.HalfFloatType : THREE3.FloatType, compression: cv })) as Uint8Array;
      const f = readExr(bytes);
      let worst = 0;
      // (its rows go from the bottom)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x,
            j = (h - 1 - y) * w + x;
          worst = Math.max(worst, Math.abs(f.channels.R[j] - R[i]) / (Math.abs(R[i]) + 1e-3), Math.abs(f.channels.B[j] - B[i]) / (Math.abs(B[i]) + 1e-3));
        }
      ok(f.w === w && f.h === h && worst < (half ? 2e-3 : 1e-7), `${half ? "half" : "float"} ${cname} from three's exporter reads back (worst ${worst.toExponential(1)})`);
    }
});

test("3D joints under load: a hanging chain's joints carry what hangs below them; a weak one breaks under the weight, not from a hit", async () => {
  await physicsReady();
  const g = 9.81;
  const scene = () => {
    const s = newScene("load", { cube: "Cube", light: "Light", camera: "Camera" });
    s.objs = s.objs.filter((o) => !o.mesh);
    s.start = 1;
    s.end = 60;
    return s;
  };
  const box = (s: Scene3, name: string, y: number, mass: number) => {
    const b = meshObj(name, cube(0.2));
    b.pos = [0, y, 0];
    b.body = { ...defaultBody("active"), shape: "box", mass, rest: { pos: [0, y, 0], rot: [0, 0, 0] } };
    s.objs.push(b);
    return b;
  };
  const pin = (s: Scene3, y: number, a: Obj3, b: Obj3 | null, extra: Partial<JointData> = {}) => {
    const j = emptyObj("J");
    j.pos = [0, y, 0];
    j.joint = { ...defaultJoint("point"), a: a.id, b: b?.id ?? null, ...extra };
    s.objs.push(j);
    return j;
  };
  // three boxes of 1, 2 and 3 kg hang one under the other from the world
  const s = scene();
  const b1 = box(s, "B1", 3, 1),
    b2 = box(s, "B2", 2.5, 2),
    b3 = box(s, "B3", 2, 3);
  const j1 = pin(s, 3.25, b1, null),
    j2 = pin(s, 2.75, b1, b2),
    j3 = pin(s, 2.25, b2, b3);
  applyFrame(s, 1);
  applyFrame(s, 40);
  const l = [j1, j2, j3].map((j) => jointLoad(j.id, 40)!);
  const want = [6 * g, 5 * g, 3 * g];
  ok(l.every((x, i) => Math.abs(x - want[i]) < want[i] * 0.06), `loads ${l.map((x) => x.toFixed(1))} N, want ${want.map((x) => x.toFixed(1))}`);
  // a box held fast to the world with another lying on it: the joint carries both (the contact counted the right way)
  const s2 = scene();
  const a = box(s2, "A", 2, 1);
  const top = box(s2, "Top", 2.4, 2);
  const jf = emptyObj("F");
  jf.pos = [0, 2, 0];
  jf.joint = { ...defaultJoint("fixed"), a: a.id, b: null };
  s2.objs.push(jf);
  applyFrame(s2, 1);
  applyFrame(s2, 40);
  const lf = jointLoad(jf.id, 40)!;
  ok(Math.abs(lf - 3 * g) < 3 * g * 0.08 && Math.abs(top.pos[1] - 2.4) < 0.02, `held fast with a box on it: ${lf.toFixed(1)} N (want ${(3 * g).toFixed(1)}), the top box at ${top.pos[1].toFixed(3)}`);
  // breaking under load: a 5 kg weight on a joint that holds 30 N falls; on one that holds 60 N it stays
  const hang = (loadAt: number) => {
    const s3 = scene();
    const w = box(s3, "W", 2, 5);
    const j = pin(s3, 2.25, w, null, { loadAt });
    applyFrame(s3, 1);
    applyFrame(s3, 30);
    return { y: w.pos[1], broke: brokenJoints(30).has(j.id) };
  };
  const weak = hang(30),
    strong = hang(60);
  ok(weak.broke && weak.y < 1, `30 N: broke, the weight fell (${weak.y.toFixed(2)})`);
  ok(!strong.broke && Math.abs(strong.y - 2) < 0.02, `60 N: held (${strong.y.toFixed(3)})`);
});

test("3D ropes and chains: a rope hangs from a point with a free end; a chain sags between two posts; a rope joint keeps a ball within its length", async () => {
  await physicsReady();
  const scene = () => {
    const s = newScene("rope", { cube: "Cube", light: "Light", camera: "Camera" });
    s.objs = s.objs.filter((o) => !o.mesh);
    s.start = 1;
    s.end = 120;
    return s;
  };
  // a rope from a point, 2 m long, started sideways: it swings down and hangs
  const s = scene();
  const hook = emptyObj("Hook");
  hook.pos = [0, 4, 0];
  s.objs.push(hook);
  const g = makeRope(s, { at: [0, 4, 0], obj: hook }, { at: [2, 4, 0], obj: null }, { ...defaultRope("rope"), links: 10, slack: 0 });
  // the far end let go: only the hook holds it
  const js = s.objs.filter((o) => o.parent === g.id && o.joint);
  const last = js[js.length - 1];
  s.objs = s.objs.filter((o) => o !== last);
  const links = s.objs.filter((o) => o.parent === g.id && o.body);
  ok(links.length === 10 && js.length === 11, `${links.length} links, ${js.length} joints`);
  applyFrame(s, 1);
  const end = links[links.length - 1];
  let low = Infinity;
  for (let f = 2; f <= 120; f++) applyFrame(s, f), (low = Math.min(low, end.pos[1]));
  const gaps = links.slice(1).map((o, i) => Math.hypot(o.pos[0] - links[i].pos[0], o.pos[1] - links[i].pos[1], o.pos[2] - links[i].pos[2]));
  ok(low < 2.3 && low > 1.9, `it swings down under the hook (the end as low as ${low.toFixed(3)}, 2.1 hanging straight)`);
  ok(Math.max(...gaps) < 0.205, `the links stay joined, nothing stretched (the middles at most ${Math.max(...gaps).toFixed(3)} apart, 0.2 straight)`);
  const fromHook = Math.hypot(links[0].pos[0], links[0].pos[1] - 4, links[0].pos[2]);
  ok(Math.abs(fromHook - 0.1) < 0.01, `the first link held at the hook (its middle ${fromHook.toFixed(3)} from it)`);
  // a chain between two posts (passive bodies)
  const s2 = scene();
  const post = (x: number) => {
    const p = meshObj(`Post${x}`, cube(0.1));
    p.pos = [x, 3, 0];
    p.body = { ...defaultBody("passive"), shape: "box" };
    s2.objs.push(p);
    return p;
  };
  const pa = post(-1),
    pb = post(1);
  const cg = makeRope(s2, { at: [-1, 3, 0], obj: pa }, { at: [1, 3, 0], obj: pb }, { ...defaultRope("chain"), links: 12 });
  const cl = s2.objs.filter((o) => o.parent === cg.id && o.body);
  applyFrame(s2, 1);
  applyFrame(s2, 90);
  const mid = cl[6];
  ok(cl.length === 12 && mid.pos[1] < 2.8 && Math.hypot(cl[0].pos[0] + 1, cl[0].pos[1] - 3) < 0.15 && Math.hypot(cl[11].pos[0] - 1, cl[11].pos[1] - 3) < 0.15, `the chain sags (middle at ${mid.pos[1].toFixed(3)}), its ends at the posts`);
  ok(cl.every((o) => Math.abs(o.pos[2]) < 0.05), "and stays in its plane");
  // a rope joint: a ball dropped 1 m from its point on a 1.5 m rope stops 1.5 m below
  const s3 = scene();
  const ball = meshObj("Ball", uvSphere(0.1, 10, 6));
  ball.pos = [0, 4, 0];
  ball.body = { ...defaultBody("active"), shape: "sphere", rest: { pos: [0, 4, 0], rot: [0, 0, 0] } };
  const rj = emptyObj("R");
  rj.pos = [0, 4.5, 0];
  rj.joint = { ...defaultJoint("rope"), a: ball.id, b: null, length: 1.5 };
  s3.objs.push(ball, rj);
  applyFrame(s3, 1);
  applyFrame(s3, 20);
  const fell = ball.pos[1];
  applyFrame(s3, 100);
  ok(fell < 3.8 && Math.abs(ball.pos[1] - 3) < 0.03, `free within its length (at ${fell.toFixed(2)} on frame 20), held at it (${ball.pos[1].toFixed(3)})`);
});

test("3D cloth and rigid bodies both ways: a hammock pinned at its corners catches a falling box and sags under it", async () => {
  await physicsReady();
  const run = (couple: boolean) => {
    const s = clothScene();
    s.objs = s.objs.filter((o) => !o.mesh);
    const cl = meshObj("Hammock", grid(2, 16, 16));
    cl.pos = [0, 2, 0];
    cl.cloth = { ...defaultCloth("cloth"), pins: [0, 16, 272, 288], couple };
    const box = meshObj("Box", cube(0.15));
    box.pos = [0, 2.6, 0];
    box.body = { ...defaultBody("active"), shape: "box", mass: 0.5, rest: { pos: [0, 2.6, 0], rot: [0, 0, 0] } };
    s.objs.push(cl, box);
    applyFrame(s, 1);
    for (let f = 2; f <= 60; f++) applyFrame(s, f);
    const m = clothAt(s, cl, 60)!;
    // the middle of the cloth (vertex 144), in the world
    return { box: box.pos[1], mid: m.v[144 * 3 + 1] + 2, corner: m.v[1] + 2 };
  };
  const one = run(false);
  ok(one.box < -5, `one way: the box falls through the cloth (to ${one.box.toFixed(1)})`);
  const both = run(true);
  ok(both.box > 1.2 && both.box < 2.3, `both ways: the cloth holds the box up (at ${both.box.toFixed(3)})`);
  ok(both.mid < both.corner - 0.1 && both.mid > both.box - 0.4, `and sags under it (the middle ${both.mid.toFixed(3)}, the corners ${both.corner.toFixed(3)}, the box ${both.box.toFixed(3)})`);
});

test("3D liquid pushes rigid bodies: in a tank of water a light box floats and a heavy one sinks", async () => {
  await physicsReady();
  const run = (water: boolean, mass: number) => {
    const s = newScene("tank", { cube: "Cube", light: "Light", camera: "Camera" });
    s.start = 1;
    s.end = 75;
    const dom = s.objs.find((o) => o.mesh)!;
    dom.fluid = { ...defaultDomain("liquid"), res: 16 };
    // water up to the middle of the tank
    const src = meshObj("Water", cube(1));
    src.pos = [0, -0.5, 0];
    src.scl = [1, 0.5, 1];
    src.fluid = defaultFlow("liquid", 1, 1);
    const floor = meshObj("Floor", cube(1));
    floor.pos = [0, -1.1, 0];
    floor.scl = [2, 0.1, 2];
    floor.body = { ...defaultBody("passive"), shape: "box" };
    const b = meshObj("Box", cube(0.2));
    b.pos = [0, 0.3, 0];
    b.body = { ...defaultBody("active"), shape: "box", mass, rest: { pos: [0, 0.3, 0], rot: [0, 0, 0] } };
    if (water) b.fluid = { role: "effector" };
    s.objs.push(src, floor, b);
    applyFrame(s, 1);
    const ys: number[] = [];
    for (let f = 2; f <= 75; f++) {
      applyFrame(s, f);
      ys.push(b.pos[1]);
    }
    const n = water ? (liquidAt(s, dom, 75), liquidCount(dom)) : 0;
    clearFluidCaches();
    return { y: b.pos[1], lowest: Math.min(...ys), n };
  };
  const dry = run(false, 15);
  ok(dry.y < -0.75, `without the water it lies on the floor (${dry.y.toFixed(2)})`);
  const light = run(true, 15);
  ok(light.y > -0.2 && light.y < 0.25, `a light box floats at the top (${light.y.toFixed(3)}; the surface at 0)`);
  ok(light.lowest > -0.6, `it dipped in and came back up (as low as ${light.lowest.toFixed(3)})`);
  ok(light.n > 1000, `${light.n} particles of water`);
  const heavy = run(true, 200);
  ok(heavy.y < -0.6, `a heavy one sinks (${heavy.y.toFixed(3)})`);
});

test("3D large scenes: copies stay GPU instances in the fast render; heavy meshes show lighter in the viewport, all of them in the render", () => {
  const s = newScene("big", { cube: "Cube", light: "Light", camera: "Camera" });
  const src = s.objs.find((o) => o.mesh)!;
  src.scl = [0.1, 0.1, 0.1];
  const host = meshObj("Ground", primitiveMesh("plane"));
  host.mods = [{ type: "scatter", target: src.id, count: 200, seed: 2, spacing: 0, slope: 180, scale: [1, 1], spin: 0, tilt: 0, align: true, keep: true, on: true }];
  s.objs.push(host);
  const sc = new THREE3.Scene();
  const bld = new Builder(sc);
  const copies = () => {
    const out: THREE3.Mesh[] = [];
    bld.items.get(host.id)!.group.traverse((o) => o.name.endsWith("_copies") && out.push(o as THREE3.Mesh));
    return out;
  };
  bld.sync(s, { render: true, shading: "rendered", instanced: true });
  const fast = copies();
  ok(fast.length === 1 && (fast[0] as THREE3.InstancedMesh).isInstancedMesh && (fast[0] as THREE3.InstancedMesh).count === 200, `the rasterized render: 200 instances of one mesh (${fast.map((m) => (m as THREE3.InstancedMesh).count)})`);
  bld.sync(s, { render: true, shading: "rendered" });
  const path = copies();
  ok(path.length === 1 && !(path[0] as THREE3.InstancedMesh).isInstancedMesh && path[0].geometry.attributes.position.count === 200 * 36, "for the path tracer: merged into one mesh");
  // a heavy mesh's stand-in
  const ball = meshObj("Ball", uvSphere(1, 64, 32));
  s.objs.push(ball);
  const tris = (render: boolean) => {
    bld.sync(s, { render, shading: "material" });
    return bld.items.get(ball.id)!.mesh!.geometry.attributes.position.count / 3;
  };
  const full = tris(false);
  ball.proxy = { kind: "lite", ratio: 0.1 };
  const lite = tris(false);
  ball.proxy = { kind: "box", ratio: 0.1 };
  const box = tris(false);
  ok(lite < full * 0.15 && lite > 20, `lighter: ${lite} of ${full} triangles`);
  ok(box === 12, `its box: ${box} triangles`);
  const bb = bld.items.get(ball.id)!.mesh!.geometry.boundingBox!;
  ok(Math.abs(bb.min.x + 1) < 1e-3 && Math.abs(bb.max.y - 1) < 1e-3, "the box round the mesh");
  ok(tris(true) === full, "the render draws all of it");
});

test("3D large scenes: a heavy modifier stack is worked out in a worker while the viewport keeps the last mesh", async () => {
  clearBg();
  const s = newScene("bg", { cube: "Cube", light: "Light", camera: "Camera" });
  const o = s.objs.find((x) => x.mesh)!;
  o.mesh = uvSphere(1, 48, 24);
  o.mods = [{ type: "subsurf", levels: 3, render: 3, on: true }];
  const sc = new THREE3.Scene();
  const bld = new Builder(sc);
  let came = 0;
  const opts = { render: false, shading: "material" as const, background: true, onMesh: () => came++ };
  const count = () => bld.items.get(o.id)!.mesh!.geometry.attributes.position.count;
  bld.sync(s, opts);
  const first = count();
  ok(isHeavy(o.id), "the stack counts as heavy (worked out here the first time)");
  o.mesh = uvSphere(1, 64, 32);
  o.rev = (o.rev ?? 0) + 1000;
  const t0 = performance.now();
  bld.sync(s, opts);
  const quick = performance.now() - t0;
  ok(count() === first && bgBusy(), `the next change goes to the worker: the old mesh stays meanwhile (${quick.toFixed(0)} ms)`);
  for (let i = 0; i < 600 && !came; i++) await new Promise((r) => setTimeout(r, 25));
  ok(came > 0, "the worker's mesh came");
  bld.sync(s, opts);
  const now = count();
  const here = finalMesh(o, false, false, null, s)!;
  ok(now > first * 1.5 && now === triangulate(here, 0).pos.length / 3, `and is drawn: ${now} points (was ${first}), as worked out on the page`);
  clearBg();
});

test("3D large scenes: simulations are worked out ahead a frame at a time, the one furthest behind first", async () => {
  await physicsReady();
  const s = newScene("ahead", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  s.start = 1;
  s.end = 24;
  const box = meshObj("Box", cube(0.2));
  box.pos = [0, 2, 0];
  box.body = { ...defaultBody("active"), shape: "box", rest: { pos: [0, 2, 0], rot: [0, 0, 0] } };
  const cl = meshObj("Cloth", grid(1, 6, 6));
  cl.pos = [2, 1, 0];
  cl.cloth = defaultCloth("cloth");
  s.objs.push(box, cl);
  clearClothCaches();
  clearBodyCache();
  let steps = 0;
  const seen: string[] = [];
  while (stepAhead(s) && steps < 200) {
    steps++;
    seen.push(`${bodiesReady(s)}/${clothReady(s, cl)}`);
  }
  ok(bodiesReady(s) === 24 && clothReady(s, cl) === 24, `both up to the last frame (${bodiesReady(s)}, ${clothReady(s, cl)} frames) in ${steps} steps`);
  ok(steps <= 50, "a frame per step");
  const even = seen.every((x) => {
    const [a, b] = x.split("/").map(Number);
    return Math.abs(a - b) <= 1;
  });
  ok(even, `side by side, the one behind first (${seen.slice(0, 6).join(" ")}…)`);
  const t0 = performance.now();
  clothAt(s, cl, 24);
  ok(performance.now() - t0 < 30, "playing back finds the frames ready");
  ok(!stepAhead(s), "nothing more to do");
});

function snapScene() {
  const s = newScene("snap", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  s.start = 1;
  s.end = 30;
  const floor = meshObj("Floor", cube(1));
  floor.pos = [0, -1.1, 0];
  floor.scl = [3, 0.1, 3];
  floor.body = { ...defaultBody("passive"), shape: "box" };
  floor.collision = { bounce: 0, friction: 0.5, kill: false };
  const box = meshObj("Box", cube(0.2));
  box.pos = [0, 1, 0];
  box.rot = [20, 10, 0];
  box.body = { ...defaultBody("active"), shape: "box", rest: { pos: [0, 1, 0], rot: [20, 10, 0] } };
  const cl = meshObj("Cloth", grid(1, 6, 6));
  cl.pos = [0, 0, 1.6];
  cl.cloth = defaultCloth("cloth");
  const dom = meshObj("Tank", cube(1));
  dom.pos = [5, 0, 0];
  dom.fluid = { ...defaultDomain("liquid"), res: 12 };
  const w = meshObj("Water", primitiveMesh("icosphere"));
  w.pos = [5, 0.3, 0];
  w.scl = [0.4, 0.4, 0.4];
  w.fluid = defaultFlow("liquid", 1, 1);
  s.objs.push(floor, box, cl, dom, w);
  return { s, cl, dom };
}
const clearSims = () => {
  clearBodyCache();
  clearClothCaches();
  clearFluidCaches();
  unstick();
};
function sameSnaps(a: Snap[], b: Snap[], at: number): string {
  const by = (l: Snap[], k: string) => l.find((p) => p.kind === k)!;
  const diff = (x: ArrayLike<number>, y: ArrayLike<number>) => {
    if (x.length !== y.length) return Infinity;
    let d = 0;
    for (let i = 0; i < x.length; i++) d = Math.max(d, Math.abs(x[i] - y[i]));
    return d;
  };
  const ba = by(a, "bodies") as BodySnap,
    bb = by(b, "bodies") as BodySnap;
  const ca = by(a, "cloth") as ClothSnap,
    cb = by(b, "cloth") as ClothSnap;
  const fa = by(a, "fluid") as FluidSnap,
    fb = by(b, "fluid") as FluidSnap;
  const d = [diff(ba.frames[at - ba.from], bb.frames[at - bb.from]), diff(ca.frames[at - ca.from], cb.frames[at - cb.from]), diff(fa.surf[at - fa.from].v, fb.surf[at - fb.from].v)];
  return d.every((x) => x < 1e-5) ? "" : d.map((x) => x.toExponential(1)).join(" ");
}

test("3D simulation caches: carried over as bytes they go on just the same, and only to the scene they were made for", async () => {
  await physicsReady();
  const { s, cl, dom } = snapScene();
  clearSims();
  while (stepAhead(s));
  const ref = takeSnaps(s);
  ok(ref.length === 3 && ref.every((p) => snapEnd(p) === 30), `all three worked out to the end (${ref.map((p) => `${p.kind} ${snapEnd(p)}`).join(", ")})`);
  // halfway, into bytes and back
  clearSims();
  bodiesUpTo(s, 12);
  clothAt(s, cl, 12);
  liquidAt(s, dom, 12);
  const bytes = packSnaps(takeSnaps(s));
  clearSims();
  const back = unpackSnaps(bytes);
  const r = adoptSnaps(s, back);
  ok(r.took === 3 && bodiesReady(s) === 12 && clothReady(s, cl) === 12 && fluidReady(s, dom) === 12, `taken back from ${(bytes.length / 1024).toFixed(0)} KB: ${bodiesReady(s)}, ${clothReady(s, cl)}, ${fluidReady(s, dom)} frames`);
  ok(adoptSnaps(s, back).took === 0, "taking them twice adds nothing");
  // going on from there
  while (stepAhead(s));
  const d = sameSnaps(ref, takeSnaps(s), 29);
  ok(!d, `going on from them comes to what going on all the way did ${d}`);
  // another scene's (a different gravity): not taken
  clearSims();
  const s2 = structuredClone(s);
  s2.physics = { ...(s2.physics ?? defaultPhysics()), gravity: [0, -5, 0] };
  ok(adoptSnaps(s2, back).took === 0 && bodiesReady(s2) === 0 && clothReady(s2, s2.objs.find((o) => o.cloth)!) === 0, "a scene that changed since does not take them");
  // a gap: frames from 5 on for a scene with none
  const later = takeSnaps(s);
  ok(later.length === 0, "(none here now)");
  ok(unpackSnaps(new Uint8Array([1, 2, 3])).length === 0 && unpackSnaps(packSnaps([])).length === 0, "a broken file gives none");
  clearSims();
});

test("3D simulation caches: a worker works the simulations out ahead and the page takes its frames as they come", async () => {
  await physicsReady();
  const { s, cl, dom } = snapScene();
  clearSims();
  while (stepAhead(s));
  const ref = takeSnaps(s);
  clearSims();
  let steps = 0;
  startAhead(
    () => s,
    () => false,
    () => steps++,
  );
  const t0 = performance.now();
  const done = () => bodiesReady(s) === 30 && clothReady(s, cl) === 30 && fluidReady(s, dom) === 30;
  for (let i = 0; i < 1200 && !done(); i++) await new Promise((r) => setTimeout(r, 25));
  const took = performance.now() - t0;
  stopAhead();
  ok(done(), `all of it came over (${bodiesReady(s)}, ${clothReady(s, cl)}, ${fluidReady(s, dom)} frames in ${took.toFixed(0)} ms, ${steps} batches)`);
  const d = sameSnaps(ref, takeSnaps(s), 29);
  ok(!d, `the same as worked out on the page ${d}`);
  clearSims();
});

test("3D joints under load count friction: a box dragged over the floor on a rope pulls with what friction takes", async () => {
  await physicsReady();
  const g = 9.81;
  const s = newScene("drag", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  s.start = 1;
  s.end = 60;
  const floor = meshObj("Floor", cube(1));
  floor.pos = [0, -1.1, 0];
  floor.scl = [8, 0.1, 2];
  floor.body = { ...defaultBody("passive"), shape: "box", friction: 0.4 };
  const box = meshObj("Box", cube(0.2));
  box.pos = [0, -0.8, 0];
  box.body = { ...defaultBody("active"), shape: "box", mass: 2, friction: 0.4, rest: { pos: [0, -0.8, 0], rot: [0, 0, 0] } };
  // pulled along by a moving block at its height, at an even 1.5 m/s
  const lead = meshObj("Lead", cube(0.2));
  lead.pos = [0.8, -0.78, 0];
  lead.body = { ...defaultBody("passive"), shape: "box" };
  const tr = { obj: lead.id, prop: "pos", keys: [] } as Track;
  setKey(tr, 1, [0.8, -0.78, 0], "linear");
  setKey(tr, 61, [3.8, -0.78, 0], "linear");
  s.tracks.push(tr);
  const rope = emptyObj("Rope");
  rope.joint = { ...defaultJoint("rope"), a: box.id, b: lead.id };
  s.objs.push(floor, box, lead, rope);
  applyFrame(s, 1);
  applyFrame(s, 58);
  let sum = 0;
  for (let f = 30; f < 58; f++) sum += jointLoad(rope.id, f)!;
  const mean = sum / 28;
  const want = 0.4 * 2 * g;
  ok(box.pos[0] > 2, `the box was dragged along (to x ${box.pos[0].toFixed(2)})`);
  ok(Math.abs(mean - want) < want * 0.15, `the rope pulls ${mean.toFixed(2)} N, friction takes ${want.toFixed(2)} N`);
});

test("3D smoke pushes rigid bodies: a jet of smoke blows a light box along the floor", async () => {
  await physicsReady();
  const run = (pushed: boolean) => {
    const s = newScene("blow", { cube: "Cube", light: "Light", camera: "Camera" });
    s.objs = s.objs.filter((o) => !o.mesh);
    s.start = 1;
    s.end = 40;
    const dom = meshObj("Air", cube(1));
    dom.scl = [2, 1, 1];
    dom.fluid = { ...defaultDomain("smoke"), res: 24 };
    const jet = meshObj("Jet", primitiveMesh("icosphere"));
    jet.pos = [-1.3, -0.7, 0];
    jet.scl = [0.3, 0.3, 0.3];
    jet.fluid = { ...defaultFlow("smoke", 1, 40), vel: [5, 0, 0] };
    const floor = meshObj("Floor", cube(1));
    floor.pos = [0, -1.1, 0];
    floor.scl = [3, 0.1, 2];
    floor.body = { ...defaultBody("passive"), shape: "box", friction: 0.3 };
    const b = meshObj("Box", cube(0.2));
    b.pos = [-0.4, -0.8, 0];
    b.body = { ...defaultBody("active"), shape: "box", mass: 0.05, friction: 0.3, rest: { pos: [-0.4, -0.8, 0], rot: [0, 0, 0] } };
    if (pushed) b.fluid = { role: "effector" };
    s.objs.push(dom, jet, floor, b);
    applyFrame(s, 1);
    applyFrame(s, 40);
    return { x: b.pos[0] };
  };
  const still = run(false);
  const blown = run(true);
  ok(Math.abs(still.x + 0.4) < 0.02, `not an effector: the smoke goes through it, it stays (x ${still.x.toFixed(3)})`);
  ok(blown.x > -0.1, `an effector: blown along the floor (x ${blown.x.toFixed(3)})`);
  clearFluidCaches();
});

async function oidnWeights(): Promise<Uint8Array> {
  const r = await fetch("/tests/paint/data/rt_hdr_alb_nrm.tza");
  if (!r.ok) throw new Error("no test weights (tests/paint/data/rt_hdr_alb_nrm.tza)");
  return new Uint8Array(await r.arrayBuffer());
}

// The network now runs in the app (ONNX Runtime, src-tauri/src/ml.rs), which these browser tests do not have. So the
// graph the app runs is read back here and worked through op by op, and checked against OIDN's U-Net worked out by
// hand; the hand U-Net then stands in for the app in the denoiser's own tests (tiles, exposure, the path tracer).
type T3 = { c: number; h: number; w: number; d: Float32Array };
function dnConv(wts: Map<string, DnTensor>, x: T3, name: string, relu = true): T3 {
  const W = wts.get(`${name}.weight`)!,
    B = wts.get(`${name}.bias`)!;
  return conv3(x, W, B, relu);
}
function conv3(x: T3, W: DnTensor, B: DnTensor, relu: boolean): T3 {
  const [oc, ic] = W.dims;
  const out = new Float32Array(oc * x.h * x.w);
  const plane = x.h * x.w;
  for (let o = 0; o < oc; o++) {
    const acc = out.subarray(o * plane, (o + 1) * plane);
    acc.fill(B.data[o]);
    for (let i = 0; i < ic; i++) {
      const src = x.d.subarray(i * plane, (i + 1) * plane);
      for (let ky = 0; ky < 3; ky++)
        for (let kx = 0; kx < 3; kx++) {
          const wv = W.data[((o * ic + i) * 3 + ky) * 3 + kx];
          if (!wv) continue;
          const dy = ky - 1,
            dx = kx - 1;
          for (let y = Math.max(0, -dy); y < Math.min(x.h, x.h - dy); y++) {
            const r = y * x.w,
              rs = (y + dy) * x.w + dx;
            for (let xx = Math.max(0, -dx); xx < Math.min(x.w, x.w - dx); xx++) acc[r + xx] += wv * src[rs + xx];
          }
        }
    }
    if (relu) for (let k = 0; k < plane; k++) if (acc[k] < 0) acc[k] = 0;
  }
  return { c: oc, h: x.h, w: x.w, d: out };
}
function pool2(x: T3): T3 {
  const h = x.h / 2,
    w = x.w / 2;
  const d = new Float32Array(x.c * h * w);
  for (let c = 0; c < x.c; c++)
    for (let y = 0; y < h; y++)
      for (let xx = 0; xx < w; xx++) {
        const at = (yy: number, xq: number) => x.d[(c * x.h + yy) * x.w + xq];
        d[(c * h + y) * w + xx] = Math.max(at(2 * y, 2 * xx), at(2 * y, 2 * xx + 1), at(2 * y + 1, 2 * xx), at(2 * y + 1, 2 * xx + 1));
      }
  return { c: x.c, h, w, d };
}
function up2(x: T3): T3 {
  const h = x.h * 2,
    w = x.w * 2;
  const d = new Float32Array(x.c * h * w);
  for (let c = 0; c < x.c; c++) for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) d[(c * h + y) * w + xx] = x.d[(c * x.h + (y >> 1)) * x.w + (xx >> 1)];
  return { c: x.c, h, w, d };
}
function cat(a: T3, b: T3): T3 {
  const d = new Float32Array((a.c + b.c) * a.h * a.w);
  d.set(a.d);
  d.set(b.d, a.d.length);
  return { c: a.c + b.c, h: a.h, w: a.w, d };
}
/** OIDN's "rt" U-Net, by hand. */
function handUnet(wts: Map<string, DnTensor>, input: T3): T3 {
  const conv = (x: T3, n: string, relu = true) => dnConv(wts, x, n, relu);
  let x = conv(input, "enc_conv0");
  const p1 = pool2(conv(x, "enc_conv1"));
  const p2 = pool2(conv(p1, "enc_conv2"));
  const p3 = pool2(conv(p2, "enc_conv3"));
  const p4 = pool2(conv(p3, "enc_conv4"));
  x = conv(conv(p4, "enc_conv5a"), "enc_conv5b");
  x = conv(conv(cat(up2(x), p3), "dec_conv4a"), "dec_conv4b");
  x = conv(conv(cat(up2(x), p2), "dec_conv3a"), "dec_conv3b");
  x = conv(conv(cat(up2(x), p1), "dec_conv2a"), "dec_conv2b");
  x = conv(conv(cat(up2(x), input), "dec_conv1a"), "dec_conv1b");
  return conv(x, "dec_conv0", false);
}
/** The denoiser on the hand U-Net, as the app's would be on its network. */
async function handDenoiser(tza?: Uint8Array): Promise<Denoiser> {
  const wts = parseTza(tza ?? (await oidnWeights()));
  return new Denoiser({
    backend: "the tests' U-Net",
    run: async (input, dims) => handUnet(wts, { c: dims[1], h: dims[2], w: dims[3], d: input }).d,
    release: () => {},
  });
}

/** Just enough of protobuf to read the ONNX model back: each field of a message, by number. */
function pbFields(b: Uint8Array): Map<number, (number | Uint8Array)[]> {
  const out = new Map<number, (number | Uint8Array)[]>();
  let p = 0;
  const varint = () => {
    let v = 0,
      m = 1;
    for (;;) {
      const x = b[p++];
      v += (x & 0x7f) * m;
      if (x < 0x80) return v;
      m *= 128;
    }
  };
  while (p < b.length) {
    const key = varint(),
      f = Math.floor(key / 8),
      wt = key & 7;
    let v: number | Uint8Array;
    if (wt === 0) v = varint();
    else if (wt === 2) {
      const n = varint();
      v = b.subarray(p, p + n);
      p += n;
    } else throw new Error(`wire type ${wt}`);
    (out.get(f) ?? out.set(f, []).get(f)!).push(v);
  }
  return out;
}
const pbStr = (v: number | Uint8Array | undefined) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : "");

/** Works the ONNX model through, op by op, for the ops the U-Net uses; checks each op's attributes as it goes. */
function runOnnx(model: Uint8Array, input: T3): T3 {
  const graph = pbFields(pbFields(model).get(7)![0] as Uint8Array);
  const vals = new Map<string, T3 | DnTensor>([["input", input]]);
  for (const t of (graph.get(5) ?? []) as Uint8Array[]) {
    const f = pbFields(t);
    const raw = f.get(9)![0] as Uint8Array;
    const data = new Float32Array(raw.slice().buffer);
    vals.set(pbStr(f.get(8)?.[0]), { dims: (f.get(1) ?? []) as number[], data });
  }
  const t3 = (n: string) => vals.get(n) as T3;
  for (const nb of (graph.get(1) ?? []) as Uint8Array[]) {
    const n = pbFields(nb);
    const ins = (n.get(1) ?? []).map(pbStr),
      outs = (n.get(2) ?? []).map(pbStr),
      op = pbStr(n.get(4)?.[0]);
    const attrs = new Map<string, number | number[] | string>();
    for (const ab of (n.get(5) ?? []) as Uint8Array[]) {
      const a = pbFields(ab);
      attrs.set(pbStr(a.get(1)?.[0]), a.get(4) ? pbStr(a.get(4)![0]) : a.get(8) ? (a.get(8) as number[]) : (a.get(3)?.[0] as number));
    }
    const want = (k: string, v: string) => {
      if (String(attrs.get(k)) !== v) throw new Error(`${op} ${outs[0]}: ${k} is ${attrs.get(k)}, not ${v}`);
    };
    let r: T3;
    if (op === "Conv") {
      want("kernel_shape", "3,3"), want("pads", "1,1,1,1"), want("strides", "1,1");
      r = conv3(t3(ins[0]), vals.get(ins[1]) as DnTensor, vals.get(ins[2]) as DnTensor, false);
    } else if (op === "Relu") {
      const x = t3(ins[0]);
      r = { ...x, d: x.d.map((v) => Math.max(0, v)) };
    } else if (op === "MaxPool") {
      want("kernel_shape", "2,2"), want("strides", "2,2");
      r = pool2(t3(ins[0]));
    } else if (op === "Resize") {
      want("mode", "nearest"), want("coordinate_transformation_mode", "asymmetric"), want("nearest_mode", "floor");
      const sc = (vals.get(ins[2]) as DnTensor).data.join(",");
      if (sc !== "1,1,2,2") throw new Error(`Resize scales ${sc}`);
      r = up2(t3(ins[0]));
    } else if (op === "Concat") {
      want("axis", "1");
      r = cat(t3(ins[0]), t3(ins[1]));
    } else if (op === "Identity") r = t3(ins[0]);
    else throw new Error(`op ${op}`);
    vals.set(outs[0], r);
  }
  return t3("output");
}

test("3D AI denoiser: OIDN's weights as an ONNX graph give what the U-Net worked out by hand gives", async () => {
  const tza = await oidnWeights();
  ok((await sha256(tza)) === OIDN_WEIGHTS.sha256, "the weights are the ones the app downloads");
  const wts = parseTza(tza);
  ok(wts.size === 32 && wts.get("dec_conv1a.weight")!.dims.join("x") === "64x73x3x3", `${wts.size} tensors`);
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const input: T3 = { c: 9, h: 16, w: 16, d: Float32Array.from({ length: 9 * 256 }, rnd) };
  const want = handUnet(wts, input);
  // the model the app is given, read back and worked through
  const got = runOnnx(unetOnnx(wts), input);
  let worst = 0;
  for (let i = 0; i < want.d.length; i++) worst = Math.max(worst, Math.abs(got.d[i] - want.d[i]));
  ok(got.c === 3 && got.d.length === 3 * 256 && worst < 1e-4, `the same within ${worst.toExponential(1)}`);
});

test("3D AI denoiser: a noisy render comes out close to the clean picture, and the same in tiles", async () => {
  const dn = await handDenoiser();
  const W = 96,
    H = 96;
  const clean = new Float32Array(W * H * 3),
    alb = new Float32Array(W * H * 3),
    nrm = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 3;
      const dx = (x - 48) / 30,
        dy = (y - 44) / 30;
      const inside = dx * dx + dy * dy < 1;
      const a = inside ? [0.8, 0.3, 0.2] : [0.5, 0.5, 0.55];
      const n = inside ? [dx, -dy, Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy))] : [0, 0, 1];
      const light = inside ? 0.3 + 1.7 * Math.max(0, 0.5 * n[0] - 0.5 * n[1] + 0.7 * n[2]) : 0.4 + (0.8 * y) / H;
      for (let c = 0; c < 3; c++) (clean[k + c] = a[c] * light), (alb[k + c] = a[c]), (nrm[k + c] = n[c]);
    }
  // a path tracer's few samples: each one all of a light's worth or none
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const noisy = clean.map((v) => {
    let s = 0;
    for (let i = 0; i < 8; i++) s += rnd() < 0.25 ? 4 : 0;
    return (v * s) / 8;
  });
  const rmse = (a: Float32Array) => Math.sqrt(a.reduce((s, v, i) => s + (v - clean[i]) ** 2, 0) / a.length);
  const t0 = performance.now();
  const out = await dn.run({ w: W, h: H, color: noisy, stride: 3, albedo: alb, normal: nrm });
  const ms = performance.now() - t0;
  ok(rmse(out) < rmse(noisy) * 0.3, `the error ${rmse(noisy).toFixed(3)} → ${rmse(out).toFixed(3)} (${ms.toFixed(0)} ms on ${dn.backend})`);
  // the edge of the disc kept: the red inside, the grey outside
  const at = (x: number, y: number) => Array.from(out.subarray((y * W + x) * 3, (y * W + x) * 3 + 3));
  const inR = at(48, 44),
    outG = at(48, 6);
  ok(inR[0] > inR[2] * 2 && Math.abs(outG[0] - outG[2]) < 0.1 * outG[2] + 0.02, `edges and colours kept (${inR.map((v) => v.toFixed(2))} / ${outG.map((v) => v.toFixed(2))})`);
  // in tiles, overlapping: the same
  const wide = { w: 192, h: 96, stride: 3, color: new Float32Array(192 * 96 * 3), albedo: new Float32Array(192 * 96 * 3), normal: new Float32Array(192 * 96 * 3) };
  for (let y = 0; y < 96; y++)
    for (let x = 0; x < 192; x++) {
      const s = (y * 96 + (x % 96)) * 3,
        d = (y * 192 + x) * 3;
      for (let c = 0; c < 3; c++) (wide.color[d + c] = noisy[s + c]), (wide.albedo[d + c] = alb[s + c]), (wide.normal[d + c] = nrm[s + c]);
    }
  const whole = await dn.run(wide);
  let tiles = 0;
  const tiled = await dn.run(wide, { tile: 128, overlap: 32, step: () => tiles++ });
  let diff = 0,
    sum = 0;
  for (let i = 0; i < whole.length; i++) (diff += Math.abs(whole[i] - tiled[i])), (sum += whole[i]);
  ok(tiles === 3 && diff / sum < 0.05, `${tiles} tiles, ${((diff / sum) * 100).toFixed(2)}% off the whole`);
  dn.release();
});

test("3D AI denoiser in the path tracer: a few samples come out smooth, close to many samples", async () => {
  setWeightsSource(oidnWeights, handDenoiser);
  const s = newScene("dn", { cube: "Cube", light: "Light", camera: "Camera" });
  s.render.engine = "path";
  s.render.w = 128;
  s.render.h = 96;
  const lum = async (samples: number, ai: boolean) => {
    s.render.samples = samples;
    s.render.denoiser = ai ? "ai" : undefined;
    s.render.denoise = 0;
    const r = await renderStill(s, { cancel: false });
    const px = r.image.getContext("2d")!.getImageData(0, 0, 128, 96).data;
    return Float32Array.from({ length: 128 * 96 }, (_, i) => (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3);
  };
  const ref = await lum(256, false);
  const few = await lum(4, false);
  const dn = await lum(4, true);
  const err = (a: Float32Array) => Math.sqrt(a.reduce((x, v, i) => x + (v - ref[i]) ** 2, 0) / a.length);
  ok(err(dn) < err(few) * 0.6, `off the 256-sample picture: ${err(few).toFixed(1)} with 4 samples, ${err(dn).toFixed(1)} denoised`);
  setWeightsSource(async () => null);
});

test("3D render passes: motion vectors in pixels, light groups alone, one EXR with everything and the layers", async () => {
  const { s, cube } = renderScene();
  cube.mat = defaultMat("#cccccc");
  const sun = lightObj("Sun", "sun");
  sun.light!.power = 4;
  sun.light!.shadow = false;
  sun.light!.group = "key";
  s.objs.push(sun);
  // 2 m a frame to the right, at the frame itself in the middle
  const tr: Track = { obj: cube.id, prop: "pos", keys: [] };
  setKey(tr, 1, [-2, 0, 0], "linear");
  setKey(tr, 3, [2, 0, 0], "linear");
  s.tracks = [tr];
  s.frame = 2;
  s.render.passes = { motion: true, lightgroups: true, exr: true, depth: true };
  const res = await renderStill(s, { cancel: false });
  ok(!!res.passes.motion && !!res.passes.lg_key, `the pictures of the passes (${Object.keys(res.passes)})`);
  ok(!!res.exr, "the EXR of everything");
  const f = readExr(res.exr!);
  const names = Object.keys(f.channels);
  for (const n of ["R", "G", "B", "A", "forward.u", "forward.v", "backward.u", "backward.v", "depth.Z", "lg_key.R"]) ok(names.includes(n), `${n} in it (${names})`);
  const W = 96,
    i = 32 * W + 48;
  // the front face 5 m off, 40° high over 64 px
  const want = (2 * 64) / (2 * 5 * Math.tan((20 * Math.PI) / 180));
  const fu = f.channels["forward.u"][i],
    bu = f.channels["backward.u"][i];
  ok(Math.abs(fu - want) < want * 0.12, `forward: ${fu.toFixed(1)} px to the right (${want.toFixed(1)} wanted)`);
  ok(Math.abs(bu + fu) < 0.5 && Math.abs(f.channels["forward.v"][i]) < 0.5, `backward the other way (${bu.toFixed(1)}), not up or down`);
  ok(f.channels["forward.u"][0] === 0, "nothing moves where nothing is");
  ok(Math.abs(f.channels["depth.Z"][i] - 5) < 0.1, `depth in metres (${f.channels["depth.Z"][i].toFixed(2)})`);
  ok(f.channels["lg_key.R"][i] > 0.05 && Math.abs(f.channels["lg_key.R"][i] - f.channels.R[i]) < 0.1 * f.channels.R[i] + 0.01, `the group's light, all of it here (${f.channels["lg_key.R"][i].toFixed(3)} of ${f.channels.R[i].toFixed(3)})`);
  // a second light outside the group: not in the group's light
  const fill = lightObj("Fill", "sun");
  fill.light!.power = 4;
  fill.light!.shadow = false;
  s.objs.push(fill);
  const f2 = readExr((await renderStill(s, { cancel: false })).exr!);
  ok(Math.abs(f2.channels["lg_key.R"][i] - f.channels["lg_key.R"][i]) < 0.02 && f2.channels.R[i] > f2.channels["lg_key.R"][i] * 1.3, `the other light only in the picture (${f2.channels["lg_key.R"][i].toFixed(3)} of ${f2.channels.R[i].toFixed(3)})`);
  // a render layer: in the same file, under its name
  newLayer(s, "Front");
  const f3 = readExr((await renderStill(s, { cancel: false })).exr!);
  const n3 = Object.keys(f3.channels);
  ok(["Front.R", "Front.A", "Front.forward.u", "R", "forward.u"].every((n) => n3.includes(n)), `the layer's channels with it (${n3.filter((n) => n.startsWith("Front."))})`);
  ok(Math.abs(f3.channels["Front.forward.u"][i] - fu) < 0.5, "the layer's motion the same");
});

test("3D ragdoll: the bones follow the animation up to the handover, then fall with its speed, held at the joints", async () => {
  await physicsReady();
  const s = newScene("rag", { cube: "Cube", light: "Light", camera: "Camera" });
  const arm = armatureObj("Body", "Hips");
  const b1 = arm.arm!.bones[0];
  arm.arm!.bones.push({ id: "b2", name: "Chest", parent: b1.id, head: [0, 1, 0], tail: [0, 2, 0], roll: 0, connect: true, deform: true });
  arm.arm!.bones.push({ id: "b3", name: "Arm", parent: "b2", head: [0, 1.8, 0], tail: [0.6, 1.8, 0], roll: 0, connect: false, deform: true });
  arm.arm!.bones.push({ id: "b4", name: "Hand", parent: "b3", head: [0.6, 1.8, 0], tail: [0.6, 1.8, 0], roll: 0, connect: true, deform: true });
  arm.pos = [0, 0.3, 0];
  const floor = meshObj("Floor", cube(1));
  floor.scl = [40, 0.1, 40];
  floor.body = { ...defaultBody("passive"), shape: "box" };
  s.objs = [arm, floor, s.objs.find((o) => o.kind === "camera")!];
  // 0.2 m a frame to the right (6 m/s), and the chest bending, up to frame 11
  const tr: Track = { obj: arm.id, prop: "pos", keys: [] };
  setKey(tr, 1, [0, 0.3, 0], "linear");
  setKey(tr, 11, [2, 0.3, 0], "linear");
  const bend: Track = { obj: arm.id, prop: "pose.b2.rot", keys: [] };
  setKey(bend, 1, [0, 0, 0], "linear");
  setKey(bend, 11, [0, 0, 30], "linear");
  s.tracks = [tr, bend];
  s.start = 1;
  s.end = 120;
  arm.rag = { ...defaultRagdoll(11), blend: 0 };
  const mats = () => poseMatrices(arm, false, s);
  const anim = () => poseMatrices({ ...arm, rag: undefined }, false, s);
  const same = (a: Map<string, THREE3.Matrix4>, b: Map<string, THREE3.Matrix4>) => [...a].every(([k, m]) => m.elements.every((x, i) => Math.abs(x - b.get(k)!.elements[i]) < 1e-6));
  const world = (bid: string, at: number[]) => new THREE3.Vector3(...at).applyMatrix4(mats().get(bid)!).applyMatrix4(objMatrix(s, arm));
  applyFrame(s, 6);
  ok(same(mats(), anim()), "frame 6: as animated");
  applyFrame(s, 11);
  ok(same(mats(), anim()), "frame 11, the handover: still as animated");
  const chestAt11 = world("b2", [0, 0, 0]);
  applyFrame(s, 16);
  const hips16 = world(b1.id, [0, 0, 0]);
  ok(!same(mats(), anim()), "frame 16: the physics has it");
  ok(hips16.x > 2.6, `carried on to the right by the speed it had (${hips16.x.toFixed(2)} m, the keys stop at 2)`);
  ok(world("b2", [0, 0, 0]).distanceTo(world(b1.id, [0, 1, 0])) < 0.03, "the chest held on the hips' tail");
  applyFrame(s, 120);
  const top = Math.max(...["b2", "b3"].map((b) => world(b, [0, b === "b3" ? 0.6 : 1, 0]).y));
  ok(top < 0.7, `lies on the floor by frame 120 (its highest point ${top.toFixed(2)} m, stood 2.3 m)`);
  ok(world("b2", [0, 0, 0]).distanceTo(world(b1.id, [0, 1, 0])) < 0.03 && world("b3", [0, 0, 0]).distanceTo(world("b2", [0, 0.8, 0])) < 0.05, "still held together");
  const hips120 = world(b1.id, [0, 0, 0]);
  ok(hips120.y > 0, `on the floor, not through it (${hips120.y.toFixed(2)})`);
  // blending over 4 frames: half way at the second
  applyFrame(s, 13);
  const phys = mats().get(b1.id)!.clone(),
    an = anim().get(b1.id)!.clone();
  arm.rag.blend = 4;
  applyFrame(s, 13);
  const half = new THREE3.Vector3().setFromMatrixPosition(mats().get(b1.id)!);
  const mid = new THREE3.Vector3().setFromMatrixPosition(phys).lerp(new THREE3.Vector3().setFromMatrixPosition(an), 0.5);
  ok(half.distanceTo(mid) < 1e-3 && mid.distanceTo(new THREE3.Vector3().setFromMatrixPosition(an)) > 0.01, `half of each at frame 13 (${half.toArray().map((x) => x.toFixed(3))})`);
  // back before the handover: as animated again
  applyFrame(s, 5);
  ok(same(mats(), anim()) && world("b2", [0, 0, 0]).distanceTo(chestAt11) > 0.5, "back at frame 5: the animation");
  arm.rag.on = false;
  applyFrame(s, 60);
  ok(same(mats(), anim()), "switched off: the animation");
});

test("3D crowds: instances of an animated model each at their own time, sharing a mesh per time, looping, scattered", () => {
  const { s, arm, col } = riggedScene();
  const c = newCollection(s, "Walker", [arm, col]);
  c.origin = [0, 0, 0];
  const inst = (name: string, x: number, off: number) => {
    const e = emptyObj(name);
    e.instOf = c.id;
    e.pos = [x, 0, 10];
    e.instOff = off;
    s.objs.push(e);
    return e;
  };
  const e1 = inst("A", 0, 0);
  inst("B", 5, 5);
  inst("C", 10, 5);
  applyFrame(s, 11);
  s.frame = 11;
  const sc = new THREE3.Scene();
  const bld = new Builder(sc);
  const opts = { render: false, shading: "material" as const };
  bld.sync(s, opts);
  const sets = () => {
    const out: THREE3.InstancedMesh[] = [];
    bld.root.traverse((o) => (o as THREE3.InstancedMesh).isInstancedMesh && o.name === "Walker_Column_instances" && out.push(o as THREE3.InstancedMesh));
    return out.filter((im) => im.visible).sort((a, b) => a.count - b.count);
  };
  ok(sets().length === 2 && sets()[0].count === 1 && sets()[1].count === 2, `a set of instances per time: ${sets().map((im) => im.count)}`);
  // each set's mesh: the column as it is at that time
  const box = (g: THREE3.BufferGeometry) => (g.computeBoundingBox(), g.boundingBox!);
  const real = (f: number) => {
    const s2 = cloneScene3(s);
    applyFrame(s2, f);
    s2.frame = f;
    const m = evalMesh(s2, s2.objs.find((o) => o.id === col.id)!)!;
    const b = new THREE3.Box3();
    for (let i = 0; i < m.v.length; i += 3) b.expandByPoint(new THREE3.Vector3(m.v[i], m.v[i + 1], m.v[i + 2]));
    return b;
  };
  const near = (a: THREE3.Box3, b: THREE3.Box3) => a.min.distanceTo(b.min) + a.max.distanceTo(b.max) < 0.02;
  const [one, two] = sets();
  ok(near(box(one.geometry), real(11)) && near(box(two.geometry), real(6)), `at frame 11 and at 6 (${box(two.geometry).max.x.toFixed(3)} vs ${real(6).max.x.toFixed(3)})`);
  ok(!near(real(11), real(6)), "and those differ");
  const spot = (im: THREE3.InstancedMesh, i: number) => {
    const m = new THREE3.Matrix4();
    im.getMatrixAt(i, m);
    return new THREE3.Vector3().setFromMatrixPosition(m);
  };
  ok(Math.abs(spot(one, 0).x - 0.5) < 1e-4 && [0, 1].map((i) => Math.round(spot(two, i).x - 0.5)).sort().join() === "10,5", "each where its empty is");
  // the same frame again: nothing made anew
  const g11 = one.geometry;
  bld.sync(s, opts);
  ok(sets()[0].geometry === g11, "the same frame: the same meshes");
  // a loop over frames 1…11: frame 22 shows what frame 12 showed, with the meshes made then
  c.loop = [1, 11];
  applyFrame(s, 12);
  s.frame = 12;
  bld.sync(s, opts);
  const at12 = sets().map((im) => im.geometry);
  applyFrame(s, 22);
  s.frame = 22;
  bld.sync(s, opts);
  ok(sets().every((im, i) => im.geometry === at12[i]) && near(box(sets()[0].geometry), real(2)), "looped: frame 22 as frame 12, the meshes kept");
  // the path tracer's copies (one per empty): at their times too
  const sc2 = new THREE3.Scene();
  const b2 = new Builder(sc2);
  delete c.loop;
  applyFrame(s, 11);
  s.frame = 11;
  b2.sync(s, { render: true, shading: "rendered" });
  const copies: THREE3.Mesh[] = [];
  b2.root.traverse((o) => o.name === "B_Column" && copies.push(o as THREE3.Mesh));
  ok(copies.length === 1 && near(box(copies[0].geometry), real(6)), "the copy of the one 5 frames late, at frame 6");
  // a crowd: 60 more around the first, each its own time and turn, not on top of each other
  const made = makeCrowd(s, e1, { count: 60, spread: 30, offsets: 10, turn: true, seed: 3 });
  ok(made.length === 60 && made.every((e) => e.instOf === c.id && Number.isInteger(e.instOff) && e.instOff! >= 0 && e.instOff! <= 10), "60 empties showing it, whole-frame offsets 0…10");
  ok(new Set(made.map((e) => e.instOff)).size > 6 && new Set(made.map((e) => e.rot[1])).size > 50, "offsets and turns of their own");
  let closest = Infinity;
  for (let i = 0; i < made.length; i++) for (let j = i + 1; j < made.length; j++) closest = Math.min(closest, Math.hypot(made[i].pos[0] - made[j].pos[0], made[i].pos[2] - made[j].pos[2]));
  ok(closest > 0.5 && made.every((e) => Math.abs(e.pos[0]) <= 15 && Math.abs(e.pos[2] - 10) <= 15), `in the square, ${closest.toFixed(2)} m apart at the closest`);
  bld.sync(s, opts);
  const all = sets();
  ok(all.reduce((n, im) => n + im.count, 0) === 63 && all.length <= 11, `${all.reduce((n, im) => n + im.count, 0)} copies in ${all.length} sets (one per time)`);
});

test("3D ragdoll 2: joint limits, its own bones hitting each other, muscles and hold (an active ragdoll)", async () => {
  await physicsReady();
  const fig = (name: string, at: [number, number, number]) => {
    const arm = armatureObj(name, "Hips");
    const b1 = arm.arm!.bones[0];
    b1.id = "b1";
    arm.arm!.bones.push({ id: "b2", name: "Chest", parent: "b1", head: [0, 1, 0], tail: [0, 2, 0], roll: 0, connect: true, deform: true });
    arm.arm!.bones.push({ id: "b3", name: "Arm", parent: "b2", head: [0, 1.8, 0], tail: [0.6, 1.8, 0], roll: 0, connect: false, deform: true });
    arm.pos = at;
    return arm;
  };
  const scene = (objs: Obj3[]) => {
    const s = newScene("rag2", { cube: "Cube", light: "Light", camera: "Camera" });
    const floor = meshObj("Floor", cube(1));
    floor.scl = [40, 0.1, 40];
    floor.body = { ...defaultBody("passive"), shape: "box" };
    s.objs = [...objs, floor];
    s.tracks = [];
    s.start = 1;
    s.end = 150;
    return s;
  };
  const turn = (m: THREE3.Matrix4) => new THREE3.Quaternion().setFromRotationMatrix(new THREE3.Matrix4().extractRotation(m));
  const rel = (ms: Map<string, THREE3.Matrix4>, p: string, c: string) => turn(ms.get(p)!).invert().multiply(turn(ms.get(c)!));
  const deg = (a: THREE3.Quaternion, b: THREE3.Quaternion) => (2 * Math.acos(Math.min(1, Math.abs(a.dot(b)))) * 180) / Math.PI;
  // limits: the chest bent 60° at the start, the joint allowed 20°
  const bent = (swing: number) => {
    const arm = fig("Body", [0, 0.3, 0]);
    arm.pose = { b2: { pos: [0, 0, 0], rot: [0, 0, 60], scl: [1, 1, 1] } };
    const s = scene([arm]);
    arm.rag = { ...defaultRagdoll(1), blend: 0, stiff: 0, swing, twist: 10 };
    const rest = poseMatrices(arm, true, s);
    let most = 0;
    for (let f = 4; f <= 60; f += 4) {
      applyFrame(s, f);
      most = Math.max(most, deg(rel(rest, "b1", "b2"), rel(poseMatrices(arm, false, s), "b1", "b2")));
    }
    return most;
  };
  const limited = bent(20),
    free = bent(180);
  ok(limited < 23, `held within 20° of the rest pose (at most ${limited.toFixed(1)}°)`);
  ok(free > 35, `and without the limit it stays bent (${free.toFixed(1)}°)`);
  // its own bones: a pole standing on the end of a bar falls across it; its top half lies on the bar (or through it)
  const pole = (self: boolean) => {
    const arm = armatureObj("Pole", "Bar");
    const bar = arm.arm!.bones[0];
    bar.id = "bar";
    bar.head = [-1, 0, 0];
    bar.tail = [1, 0, 0];
    arm.arm!.bones.push({ id: "pole", name: "Pole", parent: "bar", head: [1, 0, 0], tail: [1, 0.6, 0], roll: 0, connect: true, deform: true });
    arm.arm!.bones.push({ id: "tip", name: "Tip", parent: "pole", head: [1, 0.6, 0], tail: [1, 2.2, 0], roll: 0, connect: true, deform: true });
    arm.pose = { pole: { pos: [0, 0, 0], rot: [0, 0, 15], scl: [1, 1, 1] } };
    arm.pos = [0, 0.16, 0];
    const s = scene([arm]);
    arm.rag = { ...defaultRagdoll(1), blend: 0, thick: 0.1, stiff: 0, swing: 180, twist: 180, self };
    // the closest the tip's far part comes to the bar while it falls
    let d = Infinity,
      low = Infinity;
    for (let f = 2; f <= 90; f++) {
      applyFrame(s, f);
      const ms = poseMatrices(arm, false, s);
      const w = (b: string, y: number) => new THREE3.Vector3(0, y, 0).applyMatrix4(ms.get(b)!).applyMatrix4(objMatrix(s, arm));
      const line = new THREE3.Line3(w("bar", 0), w("bar", 2));
      for (let i = 0; i <= 24; i++) {
        const p = w("tip", 0.4 + (1.2 * i) / 24);
        d = Math.min(d, line.closestPointToPoint(p, true, new THREE3.Vector3()).distanceTo(p));
      }
      low = Math.min(low, w("tip", 1.6).y);
    }
    return { d, fell: low < 1.2 };
  };
  const hit = pole(true),
    through = pole(false);
  ok(hit.fell && through.fell, "the pole fell both times");
  ok(hit.d > 0.14 && through.d < hit.d - 0.05, `on the bar when they hit (${hit.d.toFixed(2)} m between their middles), through it when not (${through.d.toFixed(2)})`);
  // two ragdolls: one dropped on the other lies on it
  const A = fig("A", [0, 0.3, 0]),
    B = fig("B", [0.3, 2.6, 0]);
  const s2 = scene([A, B]);
  A.rag = { ...defaultRagdoll(1), blend: 0 };
  B.rag = { ...defaultRagdoll(1), blend: 0 };
  applyFrame(s2, 100);
  const pts = (o: Obj3) => {
    const ms = poseMatrices(o, false, s2);
    return ["b1", "b2"].flatMap((b) => [0, 0.5, 1].map((y) => new THREE3.Vector3(0, y, 0).applyMatrix4(ms.get(b)!).applyMatrix4(objMatrix(s2, o))));
  };
  let close = Infinity;
  for (const p of pts(A)) for (const q of pts(B)) close = Math.min(close, p.distanceTo(q));
  ok(close > 0.3, `the two keep apart (${close.toFixed(2)} m at the closest; each 0.25 thick)`);
  // an active ragdoll: muscles keep the chest bent as animated, the hold keeps it where the keys take it
  const act = (muscle: number, hold: number) => {
    const arm = fig("Body", [0, 0.3, 0]);
    const s = scene([arm]);
    const tr: Track = { obj: arm.id, prop: "pos", keys: [] };
    setKey(tr, 1, [0, 0.3, 0], "linear");
    setKey(tr, 41, [2, 0.3, 0], "linear");
    const bend: Track = { obj: arm.id, prop: "pose.b2.rot", keys: [] };
    setKey(bend, 1, [0, 0, 0], "linear");
    setKey(bend, 41, [0, 0, 40], "linear");
    s.tracks = [tr, bend];
    arm.rag = { ...defaultRagdoll(1), blend: 0, muscle, hold };
    applyFrame(s, 41);
    const ms = poseMatrices(arm, false, s);
    const an = poseMatrices({ ...arm, rag: undefined }, false, s);
    const hips = new THREE3.Vector3().setFromMatrixPosition(ms.get("b1")!).applyMatrix4(objMatrix(s, arm));
    const want = new THREE3.Vector3().setFromMatrixPosition(an.get("b1")!).applyMatrix4(objMatrix(s, arm));
    return { off: hips.distanceTo(want), bend: deg(rel(an, "b1", "b2"), rel(ms, "b1", "b2")), up: deg(turn(an.get("b1")!), turn(ms.get("b1")!)) };
  };
  const on = act(1, 1),
    off = act(0, 0);
  ok(on.off < 0.25 && on.up < 12, `held: the hips where the keys have them (${on.off.toFixed(2)} m, ${on.up.toFixed(1)}° off)`);
  ok(on.bend < 8, `the chest bent as animated (${on.bend.toFixed(1)}° off)`);
  ok(off.off > 0.5, `limp, it falls (${off.off.toFixed(2)} m off)`);
});

test("3D simulations in the worker: a mesh only the page can make goes over made; one that changes over time stays on the page", async () => {
  await physicsReady();
  // displacement by nodes (the GPU on the page): here, the +x half raised by 1
  const raise = (_o: Obj3, pos: Float32Array) => Float32Array.from({ length: pos.length / 3 }, (_, i) => (pos[i * 3] > 0.01 ? 1 : 0));
  const real = setNodeSampler(raise);
  try {
    const s = newScene("wk", { cube: "Cube", light: "Light", camera: "Camera" });
    s.objs = s.objs.filter((o) => !o.mesh);
    s.start = 1;
    s.end = 40;
    const floor = meshObj("Floor", grid(4, 8, 8));
    floor.mods = [{ type: "displace", tex: "nodes", strength: 1, mid: 0, scale: 1, detail: 1, seed: 1, dir: "y", on: true }];
    floor.mat = { ...floor.mat!, nodes: { nodes: [], links: [] } as unknown as NonNullable<Obj3["mat"]>["nodes"] };
    floor.body = { ...defaultBody("passive"), shape: "mesh" };
    const box = meshObj("Box", cube(0.2));
    box.pos = [1, 3, 0];
    box.body = { ...defaultBody("active"), shape: "box", rest: { pos: [1, 3, 0], rot: [0, 0, 0] } };
    s.objs.push(floor, box);
    const ws = workerScene(s);
    ok(!!ws, "it goes to the worker");
    const wf = ws!.objs.find((o) => o.id === floor.id)!;
    const top = (m: { v: number[] }) => Math.max(...m.v.filter((_, i) => i % 3 === 1));
    ok(!!wf.made && Math.abs(top(wf.made) - 1) < 1e-6 && !wf.mat, `with the floor made on the page (its top at ${wf.made ? top(wf.made) : "-"})`);
    ok(bodyKey(ws!) === bodyKey(s), "the same simulation as the page's (its key)");
    // the worker: no nodes there; it works the frames out on its copy, and the page takes them
    const copy = structuredClone(ws!);
    setNodeSampler(null);
    clearSims();
    bodiesUpTo(copy, 40);
    const snaps = takeSnaps(copy);
    clearSims();
    setNodeSampler(raise);
    const r = adoptSnaps(s, snaps);
    ok(r.took >= 1 && bodiesReady(s) >= 40, `the page took ${bodiesReady(s)} frames`);
    applyFrame(s, 40);
    ok(Math.abs(box.pos[1] - 1.2) < 0.05, `the box (0.4 m) lies on the raised half (${box.pos[1].toFixed(3)} m)`);
    const viaWorker = box.pos[1];
    clearSims();
    applyFrame(s, 40);
    const here = box.pos[1];
    ok(Math.abs(here - viaWorker) < 1e-3 && Math.abs(here - 1.2) < 0.05, `as it does worked out here (${here.toFixed(3)})`);
    // the floor's mesh changing over time: on the page
    s.tracks = [{ obj: floor.id, prop: "mat.metal", keys: [] }];
    setKey(s.tracks[0], 1, [0], "linear");
    setKey(s.tracks[0], 20, [1], "linear");
    ok(workerScene(s) === null, "a keyed floor stays on the page");
    s.tracks = [{ obj: floor.id, prop: "pos", keys: [] }];
    setKey(s.tracks[0], 1, [0, 0, 0], "linear");
    setKey(s.tracks[0], 20, [0, 1, 0], "linear");
    ok(workerScene(s) !== null, "moving it does not change its mesh: still the worker");
    // metaballs and vertex caches: the worker works them out itself
    s.tracks = [];
    floor.mods = [];
    const mb = meshObj("Meta", cube(1));
    mb.meta = defaultMeta("ball");
    mb.body = { ...defaultBody("passive"), shape: "hull" };
    s.objs.push(mb);
    const wm = workerScene(s);
    ok(!!wm && !wm.objs.find((o) => o.id === mb.id)!.made, "a metaball body: in the worker, as it is");
  } finally {
    setNodeSampler(real);
    clearSims();
  }
});

test("3D temporal denoising: an animation's frames take from the ones before, where they saw the same surfaces", async () => {
  const s = newScene("tmp", { cube: "Cube", light: "Light", camera: "Camera" });
  s.render.engine = "path";
  s.render.w = 96;
  s.render.h = 64;
  s.render.denoise = 0;
  s.render.denoiser = undefined;
  s.start = 1;
  s.end = 6;
  const W = 96,
    H = 64;
  const lumOf = (c: HTMLCanvasElement) => {
    const px = c.getContext("2d")!.getImageData(0, 0, W, H).data;
    return Float32Array.from({ length: W * H }, (_, i) => (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3);
  };
  const run = async (k: number) => {
    s.render.temporal = k;
    s.render.samples = 2;
    return (await renderFrames(s, 1, 6, { cancel: false })).map((r) => lumOf(r.image));
  };
  const plain = await run(0),
    temp = await run(0.9);
  s.render.temporal = 0;
  s.render.samples = 128;
  const ref = lumOf((await renderStill(s, { cancel: false })).image);
  const err = (a: Float32Array) => Math.sqrt(a.reduce((x, v, i) => x + (v - ref[i]) ** 2, 0) / a.length);
  const flick = (a: Float32Array, b: Float32Array) => a.reduce((x, v, i) => x + Math.abs(v - b[i]), 0) / a.length;
  ok(err(temp[5]) < err(plain[5]) * 0.6, `still: the sixth frame ${err(temp[5]).toFixed(1)} off the 128-sample picture (${err(plain[5]).toFixed(1)} alone)`);
  ok(flick(temp[5], temp[4]) < flick(plain[5], plain[4]) * 0.5, `less flicker frame to frame (${flick(temp[5], temp[4]).toFixed(2)} vs ${flick(plain[5], plain[4]).toFixed(2)})`);
  ok(err(temp[0]) > err(temp[5]) * 1.4, "the first frame has nothing before it");
  // a moving cube: where it was the frame before, the floor behind it (no trail)
  const { s: s2, cube } = renderScene();
  s2.render.engine = "path";
  s2.render.samples = 4;
  s2.render.denoise = 0;
  s2.world = { color: "#3355ff", strength: 1, showBg: true };
  const tr: Track = { obj: cube.id, prop: "pos", keys: [] };
  setKey(tr, 1, [-3, 0, 0], "linear");
  setKey(tr, 4, [3, 0, 0], "linear");
  s2.tracks = [tr];
  const red = (k: number) => {
    s2.render.temporal = k;
    return renderFrames(s2, 1, 3, { cancel: false });
  };
  const fr = await red(0.9);
  const at = (c: HTMLCanvasElement, x: number, y: number) => Array.from(c.getContext("2d")!.getImageData(x, y, 1, 1).data);
  // frame 3: the cube at x = 1 (right of the middle); at frame 2 it was at -1 (left of it)
  const was = at(fr[2].image, 48 - 13, 32),
    now = at(fr[2].image, 48 + 13, 32);
  ok(now[0] > 200 && was[2] > was[0] + 60, `the cube where it is (${now}), the background where it was (${was})`);
});

test("3D AI denoiser in the path traced view: after the first samples, again once they are all in, dropped when the view moves", async () => {
  setWeightsSource(oidnWeights);
  const v = new View3();
  v.el.style.cssText = "position:absolute;left:0;top:0;width:160px;height:120px";
  document.body.append(v.el);
  const until = async (f: () => boolean, ms = 90000) => {
    const t0 = performance.now();
    while (!f() && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30));
    return f();
  };
  try {
    const s = newScene("vdn", { cube: "Cube", light: "Light", camera: "Camera" });
    s.render.samples = 16;
    s.render.denoiser = "ai";
    s.render.viewDenoise = true;
    v.pathTrace = true;
    v.sync(s, { editing: null, shading: "rendered" });
    v.draw();
    const seen = new Set<number>();
    const first = await until(() => (v.denoisedAt && seen.add(v.denoisedAt), v.denoisedAt >= 16));
    ok(first, `denoised once all 16 samples are in (after ${[...seen]})`);
    ok([...seen].some((n) => n < 16), `and before, after the first few (${[...seen]})`);
    // smoother than the samples' own picture
    const raw = v.traced()!,
      dn = v.denoised!;
    const tv = (p: Float32Array) => {
      let x = 0;
      for (let i = 4; i < p.length; i += 4) x += Math.abs(p[i] - p[i - 4]);
      return x;
    };
    ok(raw.length === dn.length && tv(dn) < tv(raw) * 0.8, `the noise taken out (${(tv(dn) / tv(raw)).toFixed(2)} of the samples' pixel-to-pixel change)`);
    // the view moves: the samples start over, the denoised picture goes until the next
    v.orbitBy(0.3, 0);
    ok(v.denoisedAt === 0 && !v.denoised, "the view moved: the old denoised picture dropped at once (not after the next sample)");
    ok(await until(() => v.denoisedAt > 0), `denoised again (${v.denoisedAt})`);
    // off: the samples' own picture
    s.render.viewDenoise = false;
    v.sync(s, { editing: null, shading: "rendered" });
    v.orbitBy(-0.3, 0);
    ok(await until(() => v.samples >= 16, 30000) && !v.denoised, "switched off: none");
  } finally {
    v.el.remove();
    v.dispose();
    setWeightsSource(async () => null);
  }
});

test("3D crowds 2: each its own size, colour and pace; walking to a goal or along a path without sliding feet; lighter far off", async () => {
  await physicsReady();
  const s = newScene("walk", { cube: "Cube", light: "Light", camera: "Camera" });
  s.objs = s.objs.filter((o) => !o.mesh);
  s.start = 1;
  s.end = 700;
  // a walk cycle in place: the foot goes back 1 m on the ground over 5 frames, then forward in the air
  const foot = meshObj("Foot", cube(0.1));
  const ft: Track = { obj: foot.id, prop: "pos", keys: [] };
  for (const [f, v] of [[1, [0, 0.1, 0.5]], [6, [0, 0.1, -0.5]], [7, [0, 0.3, -0.3]], [10, [0, 0.3, 0.3]], [11, [0, 0.1, 0.5]]] as [number, number[]][]) setKey(ft, f, v, "linear");
  const body = meshObj("Body", uvSphere(0.3, 24, 12));
  body.pos = [0, 1.2, 0];
  body.lod = [{ dist: 20, ratio: 0.25 }];
  s.tracks = [ft];
  s.objs.push(foot, body);
  const c = newCollection(s, "Walker", [foot, body]);
  c.origin = [0, 0, 0];
  c.loop = [1, 11];
  const st = strideOf(s, c);
  ok(!!st && Math.abs(st.perFrame - 0.2) < 0.005 && st.fwd[1] > 0.99, `the stride: ${st?.perFrame.toFixed(3)} m a frame, walking towards +z (${st?.fwd.map((x) => x.toFixed(2))})`);
  // a crowd, each different
  const first = emptyObj("W");
  first.instOf = c.id;
  s.objs.push(first);
  const made = makeCrowd(s, first, { count: 30, spread: 12, offsets: 10, turn: true, seed: 4, scaleVar: 0.2, tint: 0.5, rateVar: 0.3 });
  ok(new Set(made.map((e) => e.scl[0])).size > 20 && made.every((e) => Math.abs(e.scl[0] - 1) <= 0.2001 && e.scl[0] === e.scl[1]), "sizes of their own (up to 20% off)");
  ok(new Set(made.map((e) => e.instTint)).size > 20 && new Set(made.map((e) => e.instRate)).size > 10 && made.every((e) => Math.abs(e.instRate! - 1) <= 0.3001), "colours and paces of their own");
  const e0 = made[0];
  ok(instTime(e0, c, 5) === Math.round(((((5 - e0.instOff!) * e0.instRate! - 1) % 10) + 10) % 10 * 4 + 4) / 4, `its own pace in the loop (${instTime(e0, c, 5)})`);
  const bld = new Builder(new THREE3.Scene());
  applyFrame(s, 1);
  bld.sync(s, { render: false, shading: "material", eye: [0, 1, 0] });
  const sets = (name: string) => {
    const out: THREE3.InstancedMesh[] = [];
    bld.root.traverse((o) => (o as THREE3.InstancedMesh).isInstancedMesh && o.name === name && o.visible && out.push(o as THREE3.InstancedMesh));
    return out;
  };
  const feet = sets("Walker_Foot_instances");
  const col = new THREE3.Color();
  const tinted = feet.every((im) => !!im.instanceColor) && feet.some((im) => (im.getColorAt(0, col), Math.abs(col.r - col.g) + Math.abs(col.g - col.b) > 0.02));
  ok(tinted, "each copy drawn in its own colour");
  // far off: the body with a quarter of its triangles
  for (const e of made.slice(0, 5)) e.pos = [e.pos[0], 0, e.pos[2] + 40];
  bld.sync(s, { render: false, shading: "material", eye: [0, 1, 0] });
  const tris = sets("Walker_Body_instances").map((im) => [im.geometry.getAttribute("position").count / 3, im.count]);
  ok(tris.length === 2 && Math.min(...tris.map((x) => x[0])) < Math.max(...tris.map((x) => x[0])) * 0.4 && tris.find((x) => x[1] === 5)![0] < tris.find((x) => x[1] === 26)![0], `5 far with fewer triangles (${tris.map((x) => `${x[1]}×${x[0]}`)})`);
  s.objs = s.objs.filter((o) => !made.includes(o) && o !== first);
  s.tracks = s.tracks.filter((t) => t.obj === foot.id);
  // walking: six to a goal 30 m off, a rock on the way
  const goal = emptyObj("Goal");
  goal.pos = [0, 0, 30];
  const rock = meshObj("Rock", cube(1));
  rock.pos = [0, 1, 15];
  rock.body = { ...defaultBody("passive"), shape: "box" };
  s.objs.push(goal, rock);
  const walkers = [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5].map((x, i) => {
    const e = emptyObj(`P${i}`);
    e.instOf = c.id;
    e.pos = [x, 0, 0];
    e.instOff = i;
    e.instRate = 1.3;
    s.objs.push(e);
    return e;
  });
  const r = walkCrowd(s, walkers, { goal: goal.id, speed: 1.4, speedVar: 0.1, space: 0.4, from: 1, to: 700, seed: 2 });
  ok(r.walked === 6 && Math.abs((r.stride ?? 0) - 0.2) < 0.005 && walkers.every((e) => e.instRate === undefined), `six walking with the stride (${r.stride})`);
  const at = (f: number) => {
    applyFrame(s, f);
    return walkers.map((e) => ({ x: e.pos[0], z: e.pos[2], yaw: e.rot[1], ph: f - (e.instOff ?? 0) }));
  };
  let rockGap = Infinity,
    apart = Infinity;
  for (let f = 1; f <= 700; f += 3) {
    const p = at(f);
    for (const a of p) rockGap = Math.min(rockGap, Math.hypot(a.x, a.z - 15));
    for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) apart = Math.min(apart, Math.hypot(p[i].x - p[j].x, p[i].z - p[j].z));
  }
  ok(rockGap > Math.SQRT2 + 0.25, `round the rock (${rockGap.toFixed(2)} m from its middle at the closest, it is ${Math.SQRT2.toFixed(2)} across the corner)`);
  ok(apart > 0.55, `never on top of each other (${apart.toFixed(2)} m at the closest)`);
  const end = at(700);
  ok(end.every((a) => Math.hypot(a.x, a.z - 30) < 4), `at the goal by frame 700 (${end.map((a) => Math.hypot(a.x, a.z - 30).toFixed(1))} m off)`);
  // the feet do not slide: the cycle goes on by as much as they walk
  const a0 = at(100),
    a1 = at(140);
  let worst = 0,
    turn = 0;
  walkers.forEach((_, i) => {
    let walked = 0;
    let prev = a0[i];
    for (let f = 101; f <= 140; f++) {
      const q = at(f)[i];
      walked += Math.hypot(q.x - prev.x, q.z - prev.z);
      prev = q;
    }
    const cycle = (a1[i].ph - a0[i].ph) * 0.2;
    worst = Math.max(worst, Math.abs(cycle - walked) / walked);
    const dir = (Math.atan2(a1[i].x - a0[i].x, a1[i].z - a0[i].z) * 180) / Math.PI;
    turn = Math.max(turn, Math.abs(((a1[i].yaw - dir + 540) % 360) - 180));
  });
  ok(worst < 0.05, `the cycle as far on as they walked (at most ${(worst * 100).toFixed(1)}% off)`);
  ok(turn < 20, `facing the way they go (at most ${turn.toFixed(0)}° off)`);
  // along a path: along x, then along z
  const path = meshObj("Path", { v: [0, 0, 0, 20, 0, 0, 20, 0, 20], f: [], e: [[0, 1], [1, 2]] } as MeshData);
  path.path = true;
  s.objs.push(path);
  s.end = 1100;
  const r2 = walkCrowd(s, walkers, { goal: path.id, speed: 1.4, speedVar: 0.1, space: 0.4, from: 1, to: 1100, seed: 2 });
  ok(r2.walked === 6, "along the path");
  const off = (x: number, z: number) => Math.min(z <= 0 ? Math.hypot(Math.max(0, x - 20), z) : Infinity, Math.abs(z) + (x > 20 ? x - 20 : 0), Math.abs(x - 20) + (z < 0 ? -z : z > 20 ? z - 20 : 0));
  let most = 0;
  for (let f = 100; f <= 1100; f += 20) for (const a of at(f)) most = Math.max(most, off(a.x, a.z));
  const fin = at(1100);
  ok(most < 3.5, `kept to it (at most ${most.toFixed(1)} m off; straight across would be 7)`);
  ok(fin.every((a) => Math.hypot(a.x - 20, a.z - 20) < 4.5), `at its end (${fin.map((a) => Math.hypot(a.x - 20, a.z - 20).toFixed(1))} m off)`);
});
// ---------------------------------------------------------------- the Record tab's settings (capconfig.ts)

test("recording: canvas size, camera corner, encoder, presets, file name", () => {
  const eq = (a: unknown, b: unknown, what: string) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
  eq(capCanvasSize("source", 2560, 1440), [2560, 1440], "the source's own size");
  eq(capCanvasSize("1080", 2560, 1440), [1920, 1080], "1080p from 1440p");
  eq(capCanvasSize("720", 1366, 768), [1280, 720], "720p from 1366x768, even");
  eq(capCanvasSize("source", 1365, 767), [1366, 768], "an odd size made even");
  const cam = (corner: "tl" | "br", w: number, round: boolean) => capRectPx(capNewLayer("camera", { ...capCornerRect(corner, w, 16 / 9, round), circle: round }), 1920, 1080);
  eq(cam("br", 0.25, false), [1408, 778, 480, 270], "bottom right, 16:9");
  eq(cam("tl", 0.25, true), [32, 32, 480, 480], "top left, round (square)");
  eq(capRectPx(capNewLayer("screen"), 1280, 720), [0, 0, 1280, 720], "the screen fills the canvas");
  eq(capPickEncoder(["libx264", "h264_qsv", "h264_nvenc"], "auto"), "h264_nvenc", "auto picks the GPU");
  eq(capPickEncoder(["libx264", "h264_amf"], "h264_nvenc"), "h264_amf", "a missing choice falls back");
  eq(capPickEncoder(["libx264", "h264_nvenc"], "libx264"), "libx264", "the chosen one");
  eq(capPickEncoder([], "auto"), "libx264", "nothing listed");
  const nv = capPresetsOf("h264_nvenc");
  ok(nv.list.length === 7 && nv.list[0][0] === "p1" && nv.def === "p5", `NVENC P1…P7, P5 by default (${nv.def})`);
  ok(capPresetsOf("h264_amf").def === "quality" && capPresetsOf("h264_qsv").def === "medium" && capPresetsOf("libx264").def === "veryfast", "the others' defaults");
  ok(capPresetsOf("h264_qsv").list.every(([v]) => v !== "ultrafast" && v !== "superfast"), "QSV has no ultrafast");
  ok(Math.abs(capDbToGain(-6) - 0.501) < 0.001 && capDbToGain(0) === 1 && Math.abs(capDbToGain(20) - 10) < 1e-9, "dB to gain");
  eq(capRecordPath("D:/Video/", new Date(2026, 11, 5, 9, 4, 7)), "D:/Video\\NekoRMedia 2026-12-05 09-04-07.mkv", "file name");
  eq(capRecordPath("D:/Video", new Date(2026, 11, 5, 9, 4, 7), true), "D:/Video\\NekoRMedia_2026-12-05_09-04-07.mkv", "file name without spaces");
  eq(capExpandText("{time} · {date}!", new Date(2026, 11, 5, 9, 4, 7)), `09:04 · ${new Date(2026, 11, 5).toLocaleDateString()}!`, "a clock in a text layer");
});

test("recording: the preview's sharpness", () => {
  const eq = (a: unknown, b: unknown, what: string) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
  eq(capPreviewOf(2, 1920), { width: 640, q: 7 }, "the default, as before");
  eq(capPreviewOf(5, 2560), { width: 1920, q: 2 }, "the sharpest");
  eq(capPreviewOf(5, 1280), { width: 1280, q: 2 }, "never wider than the canvas");
  eq(capPreviewOf(1, 1920), { width: 480, q: 9 }, "the lightest");
  eq(capPreviewOf(9, 1920), capPreviewOf(5, 1920), "out of range: kept in");
  ok(capNormalize({}).preview === 2 && capNormalize({ preview: 4 }).preview === 4 && capNormalize({ preview: "x" }).preview === 2 && capNormalize({ preview: 99 }).preview === 5, "kept in the settings");
  const s = capNormalize({ preview: 4 });
  const c = capBuildConfig(s, { screens: [{ index: 0, width: 2560, height: 1440, thumb: "" }], cameras: [], mics: [], speakers: [] }, { record: null, streams: [] }, []);
  ok(c.previewWidth === 1280 && c.previewQuality === 3, `into the run (${c.previewWidth}, q ${c.previewQuality})`);
  // only previewing, the canvas is built at the preview's size, the layers in the same places; recording, at full size
  ok(c.width === 1280 && c.height === 720, `the preview's canvas (${c.width}×${c.height})`);
  const r = capBuildConfig(s, { screens: [{ index: 0, width: 2560, height: 1440, thumb: "" }], cameras: [], mics: [], speakers: [] }, { record: "x.mkv", streams: [] }, []);
  ok(r.width === 2560 && r.height === 1440 && r.previewWidth === 1280, `the recording's canvas (${r.width}×${r.height})`);
  ok(JSON.stringify(c.place.slots[0].rect) === JSON.stringify(r.place.slots[0].rect.map((v) => v / 2)), `the screen in the same place (${c.place.slots[0].rect}, ${r.place.slots[0].rect})`);
});

test("recording: older settings become sources and a scene", () => {
  // before scenes and layers: the screen and camera were switches, the camera had a corner and a size
  const s = capNormalize({ screen: { index: 1, on: true, cursor: false }, camera: { on: true, name: "Cam", mode: "", corner: "tl", size: 0.2, circle: true, mirror: true }, mic: { on: false }, quality: "medium" });
  ok(s.sources.length === 2 && s.sources[0].kind === "screen" && s.sources[0].index === 1 && !s.sources[0].cursor && s.sources[1].device === "Cam", `the sources (${JSON.stringify(s.sources)})`);
  ok(s.scenes.length === 1 && s.scene === s.scenes[0].id, "one scene, shown");
  const ls = s.scenes[0].layers;
  ok(ls.length === 2 && ls[0].kind === "screen" && ls[0].src === s.sources[0].id && ls[1].src === s.sources[1].id, `screen, then camera (${ls.map((l) => l.kind)})`);
  const c = ls[1];
  ok(c.visible && c.circle && c.mirror && Math.abs(c.w - 0.2) < 1e-9 && c.y === 0.03, `the camera kept (${JSON.stringify(c)})`);
  ok(!s.mic.on && s.system.on && s.quality === "medium" && s.transition.kind === "fade", "the rest kept");
  // layers without scenes (the version before): two screens and an unknown kind, one screen kept
  const e = capNormalize({ screen: { index: 0 }, camera: { name: "Cam" }, layers: [{ kind: "screen", id: "a" }, { kind: "text", id: "t", text: "hi" }, { kind: "screen", id: "b" }, { kind: "blob" }, { kind: "camera", id: "c", x: "bad" }] });
  const el = e.scenes[0].layers;
  ok(el.map((l) => l.id).join() === "a,t,c", `cleaned (${el.map((l) => l.id)})`);
  ok(el[1].text === "hi" && el[1].font === "Inter Variable" && el[1].src === undefined && typeof el[2].x === "number", "defaults filled in");
  // a camera layer with no camera chosen goes
  const f = capNormalize({ layers: [{ kind: "screen", id: "a" }, { kind: "camera", id: "c" }] });
  ok(f.scenes[0].layers.map((l) => l.id).join() === "a" && f.sources.length === 1, "no camera, no camera layer");
  // nothing saved, or rubbish: one display, one scene showing it
  const d = capNormalize(null);
  ok(d.sources.length === 1 && d.scenes.length === 1 && d.scenes[0].layers.length === 1 && d.scenes[0].layers[0].src === d.sources[0].id, "defaults");
  // the new shape: scenes kept, a layer of a source that is not there dropped, the shown scene kept
  const n = capNormalize({
    sources: [{ id: "S", kind: "screen", index: 0 }, { id: "C", kind: "camera", device: "Cam" }, { id: "X", kind: "window" }],
    scenes: [{ id: "one", layers: [{ kind: "screen", id: "a", src: "S" }, { kind: "camera", id: "b", src: "S" }] }, { id: "two", name: "Talk", layers: [{ kind: "camera", id: "c", src: "C" }] }],
    scene: "two",
    transition: { kind: "cut", ms: 99999 },
  });
  ok(n.sources.map((x) => x.id).join() === "S,C" && n.scenes.length === 2 && n.scene === "two" && n.scenes[1].name === "Talk", "scenes and sources kept");
  ok(n.scenes[0].layers.map((l) => l.id).join() === "a", "a camera layer showing a display goes");
  ok(n.transition.kind === "cut" && n.transition.ms === 5000, `the transition (${JSON.stringify(n.transition)})`);
  ok(capNormalize({ scenes: [], sources: [], scene: "gone" }).scenes.length === 1, "no scenes: one");
});

test("recording: one run for every scene", () => {
  const eq = (a: unknown, b: unknown, what: string) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
  // the slots: an order each scene's own pictures fit into
  eq(capSlotsOf([[0, 1], [1]]), [0, 1], "a scene with less");
  const both = capSlotsOf([[0, 1], [1, 0]]);
  ok(both.length === 3 && (both.join() === "0,1,0" || both.join() === "1,0,1"), `the camera under the screen in another scene (${both})`);
  eq(capSlotsOf([[0], [1], [2]]), [0, 1, 2], "a source each");
  eq(capSlotsOf([]), [], "none");
  // a scene in a run
  const L = (kind: "screen" | "camera" | "image" | "text" | "rect", id: string, src?: string, visible = true) => capNewLayer(kind, { id, src, visible });
  const scene = { id: "x", name: "", layers: [L("screen", "s", "S"), L("rect", "r"), L("text", "t", undefined, false), L("camera", "c", "C"), L("image", "i")] };
  const run = { sources: ["S", "C"], slots: [0, 1], hud: true };
  const r = capSceneRun(scene, run, 1280, 720);
  eq(r.groups, [[], ["r", "t"], ["i"]], "the HUD layers just above the picture under them");
  eq(r.missing, [], "nothing missing");
  ok(r.slots[0].visible && JSON.stringify(r.slots[0].rect) === "[0,0,1280,720]" && r.slots[1].visible, `placed (${JSON.stringify(r.slots)})`);
  // the camera shown under the screen: in a run with the camera first too
  const flip = { id: "y", name: "", layers: [L("camera", "c2", "C"), L("screen", "s2", "S", false)] };
  const r2 = capSceneRun(flip, { sources: ["S", "C"], slots: [1, 0, 1], hud: true }, 1280, 720);
  ok(r2.slots[0].visible && !r2.slots[1].visible && !r2.slots[2].visible && r2.missing.length === 0, `the run's own order (${JSON.stringify(r2.slots.map((x) => x.visible))})`);
  // the same scene in a run that cannot show it: the screen is missing
  const r3 = capSceneRun(flip, run, 1280, 720);
  eq(r3.missing, ["s2"], "out of the run's order");
  eq(capSceneRun({ id: "z", name: "", layers: [L("camera", "c3", "D")] }, run, 1280, 720).missing, ["c3"], "a source the run does not have");
  // a run with no HUD: text cannot show
  eq(capSceneRun({ id: "w", name: "", layers: [L("screen", "s4", "S"), L("text", "t4")] }, { sources: ["S"], slots: [0], hud: false }, 1280, 720).missing, ["t4"], "no pictures");
  // a round camera is square
  const round = capSceneRun({ id: "v", name: "", layers: [capNewLayer("camera", { src: "C", circle: true, mirror: true, x: 0, y: 0, w: 0.25, h: 0.2 })] }, run, 1280, 720);
  ok(round.slots[1].circle && round.slots[1].mirror && round.slots[1].rect[2] === round.slots[1].rect[3], `round (${JSON.stringify(round.slots[1])})`);
});

test("recording: settings become the backend's run", () => {
  const dev: CapDevices = {
    screens: [
      { index: 0, width: 2560, height: 1440, thumb: "" },
      { index: 1, width: 1920, height: 1080, thumb: "" },
    ],
    cameras: ["Cam"],
    mics: [],
    speakers: [],
  };
  const s = capNormalize({
    sources: [
      { id: "S", kind: "screen", index: 1, cursor: true },
      { id: "C", kind: "camera", device: "Cam", mode: "1280x720@30:mjpeg" },
      { id: "N", kind: "camera", device: "Gone" },
    ],
    scenes: [
      { id: "game", layers: [{ kind: "screen", id: "s", src: "S" }, { kind: "camera", id: "c", src: "C", ...capCornerRect("tl", 0.2, 16 / 9, false) }] },
      { id: "talk", layers: [{ kind: "camera", id: "c2", src: "C", x: 0, y: 0, w: 1, h: 1 }, { kind: "text", id: "t", text: "hi" }, { kind: "camera", id: "n", src: "N" }] },
      { id: "idle", layers: [] },
    ],
    scene: "game",
    canvas: "720",
    quality: "same",
  });
  s.dests.twitch.on = true;
  let c = capBuildConfig(s, dev, { record: "D:/a.mkv", streams: ["twitch"] }, ["libx264", "h264_nvenc"]);
  const scr = c.sources[0];
  ok(c.sources.length === 2 && scr.kind === "screen" && scr.index === 1 && scr.width === 1920 && scr.region === null, `the second display and the camera that is there (${JSON.stringify(c.sources)})`);
  const cam = c.sources[1];
  ok(cam.kind === "camera" && cam.size === "1280x720" && cam.fps === 30 && cam.mjpeg, `the camera's mode (${JSON.stringify(cam)})`);
  ok(c.width === 1280 && c.height === 720, `720p canvas (${c.width}x${c.height})`);
  ok(JSON.stringify(c.slots) === "[0,1]" && c.hud, `slots (${c.slots}), with pictures`);
  ok(c.place.set === 0 && JSON.stringify(c.place.slots[0].rect) === "[0,0,1280,720]" && c.place.slots[1].rect[0] === 22, `the shown scene placed (${JSON.stringify(c.place)})`);
  ok(c.streams.length === 1 && c.streams[0].id === "twitch" && c.streams[0].server.startsWith("rtmp://"), "to Twitch");
  ok(c.encoder === "h264_nvenc" && c.preset === "" && c.audio && c.record === "D:/a.mkv" && !c.fast, "encoder, preset, sound, file");
  ok(c.recordQuality === null && c.quality === 18, `the recording shares the stream (${c.recordQuality})`);
  // its own quality
  s.quality = "best";
  c = capBuildConfig(s, dev, { record: "D:/a.mkv", streams: ["twitch"] }, []);
  ok(c.recordQuality === 14 && c.quality === 14, `best (${c.recordQuality})`);
  c = capBuildConfig(s, dev, { record: "D:/a.mkv", streams: [] }, []);
  ok(c.recordQuality === null && c.quality === 14 && c.encoder === "libx264", "recording alone: no second encoding");
  // another scene shown: the same run, its own place
  s.scene = "game";
  const c1 = capBuildConfig(s, dev, { record: null, streams: [] }, []);
  s.scene = "talk";
  const c2 = capBuildConfig(s, dev, { record: null, streams: [] }, []);
  ok(capStructureOf(c2) === capStructureOf(c1) && JSON.stringify(c2.place) !== JSON.stringify(c1.place), "switching scenes keeps the run, only the place changes");
  ok(JSON.stringify(c2.slots) === JSON.stringify(c.slots) && !c2.place.slots[0].visible && c2.place.slots[1].visible, `talk: the camera alone (${JSON.stringify(c2.place.slots.map((x) => x.visible))})`);
  ok(capStructureOf(capBuildConfig(s, dev, { record: null, streams: [] }, [])) === capStructureOf({ ...c2, place: { slots: [], set: 1 } }), "the place is not structure");
  // the camera under the screen in a scene: three slots so both scenes fit
  s.scenes[1].layers.push(capNewLayer("screen", { id: "s3", src: "S" }));
  c = capBuildConfig(s, dev, { record: null, streams: [] }, []);
  ok(c.slots.length === 3, `a slot more (${c.slots})`);
  // the fast path: no HUD unless a scene has a HUD layer
  const f = capNormalize({ sources: [{ id: "S", kind: "screen", index: 0 }], scenes: [{ id: "a", layers: [{ kind: "screen", id: "s", src: "S" }] }], fast: true });
  c = capBuildConfig(f, dev, { record: "x.mkv", streams: [] }, []);
  ok(c.fast && !c.hud && c.width === 2560, `fast, no pictures (${c.hud})`);
  f.fast = false;
  ok(capBuildConfig(f, dev, { record: "x.mkv", streams: [] }, []).hud, "otherwise pictures for new layers");
  // a part of the screen, at its own size; a display that went away falls back to the first
  f.sources[0].region = [100, 50, 800, 600];
  c = capBuildConfig(f, dev, { record: "x.mkv", streams: [] }, []);
  ok(f.canvas === "source" && c.width === 800 && c.height === 600 && JSON.stringify((c.sources[0] as { region: number[] }).region) === "[100,50,800,600]", `a region (${c.width}x${c.height})`);
  f.sources[0].region = null;
  f.sources[0].index = 7;
  c = capBuildConfig(f, dev, { record: "x.mkv", streams: [] }, []);
  ok(c.sources[0].kind === "screen" && c.sources[0].index === 0 && c.width === 2560, "a missing display falls back to the first");
  // no display at all: 1080p for the camera
  const k = capNormalize({ sources: [{ id: "C", kind: "camera", device: "Cam" }], scenes: [{ id: "a", layers: [{ kind: "camera", id: "c", src: "C" }] }] });
  k.mic.on = k.system.on = false;
  c = capBuildConfig(k, { ...dev, screens: [] }, { record: "x.mkv", streams: [] }, []);
  ok(c.sources.length === 1 && c.width === 1920 && c.height === 1080 && !c.audio, `camera only (${c.width}x${c.height})`);
});

test("recording: a window as a source", () => {
  const eq = (a: unknown, b: unknown, what: string) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
  const dev: CapDevices = { screens: [{ index: 0, width: 1920, height: 1080, thumb: "" }], cameras: [], mics: [], speakers: [] };
  // saved settings: a window with a title kept (with its program), one without a window chosen dropped with its layer,
  // a window layer showing a display dropped
  const s = capNormalize({
    sources: [
      { id: "S", kind: "screen", index: 0 },
      { id: "W", kind: "window", title: "Notes — draft", exe: "notes.exe", cursor: false },
      { id: "E", kind: "window", title: "" },
    ],
    scenes: [
      { id: "work", layers: [{ kind: "screen", id: "s", src: "S" }, { kind: "window", id: "w", src: "W", x: 0.5, y: 0.5, w: 0.5, h: 0.5, circle: true, mirror: true }, { kind: "window", id: "e", src: "E" }, { kind: "window", id: "x", src: "S" }] },
      { id: "solo", layers: [{ kind: "window", id: "w2", src: "W" }] },
    ],
    scene: "work",
  });
  eq(s.sources.map((x) => x.id), ["S", "W"], "the sources");
  const w = s.sources[1];
  ok(w.kind === "window" && w.title === "Notes — draft" && w.exe === "notes.exe" && !w.cursor, `the window kept (${JSON.stringify(w)})`);
  eq(s.scenes[0].layers.map((l) => l.id), ["s", "w"], "its layers");
  // usable whether or not it is open now (the run goes on without a window that is not there, and says so)
  ok(capUsable(w, dev) && capUsable(w, null) && !capUsable({ ...w, title: "" }, dev), "usable with a title");
  // into the run: by its title and program, laid out like a display (never round or mirrored), in both scenes
  const c = capBuildConfig(s, dev, { record: "D:/a.mkv", streams: [] }, []);
  eq(c.sources[1], { kind: "window", title: "Notes — draft", exe: "notes.exe", cursor: false, game: false, gdi: false }, "the backend's window");
  // a game: kept as one, and the backend told so (it grabs the game's part of its display, nothing goes into the game)
  const g = capNormalize({ sources: [{ id: "G", kind: "window", title: "Delta Force", exe: "game.exe", game: true }, { id: "S", kind: "screen", game: true }], scenes: [{ id: "a", layers: [{ kind: "window", id: "g", src: "G" }] }], scene: "a" });
  ok(g.sources[0].game && !g.sources[1].game, "only a window is a game");
  eq(capBuildConfig(g, dev, { record: "D:/a.mkv", streams: [] }, []).sources[0], { kind: "window", title: "Delta Force", exe: "game.exe", cursor: true, game: true, gdi: false }, "the backend's game");
  eq(c.slots, [0, 1], "a slot each");
  const p = c.place.slots[1];
  ok(p.visible && !p.circle && !p.mirror && JSON.stringify(p.rect) === "[960,540,960,540]", `placed (${JSON.stringify(p)})`);
  ok(c.width === 1920 && c.height === 1080, "the canvas from the display");
  s.scene = "solo";
  const c2 = capBuildConfig(s, dev, { record: null, streams: [] }, []);
  ok(capStructureOf(c2) === capStructureOf(capBuildConfig({ ...s, scene: "work" }, dev, { record: null, streams: [] }, [])) && !c2.place.slots[0].visible && c2.place.slots[1].visible, "another scene: the same run, the window alone");
  // an unknown program: null
  s.sources[1].exe = "";
  eq((capBuildConfig(s, dev, { record: null, streams: [] }, []).sources[1] as { exe: string | null }).exe, null, "no program");
  // a window alone: 1080p canvas
  const k = capNormalize({ sources: [{ id: "W", kind: "window", title: "Game" }], scenes: [{ id: "a", layers: [{ kind: "window", id: "w", src: "W" }] }] });
  const ck = capBuildConfig(k, { ...dev, screens: [] }, { record: "x.mkv", streams: [] }, []);
  ok(ck.sources.length === 1 && ck.sources[0].kind === "window" && ck.sources[0].cursor && ck.width === 1920 && ck.height === 1080, `window only (${JSON.stringify(ck.sources)} ${ck.width}x${ck.height})`);
  // its own size, smaller to fit, in the middle; unknown (minimized): the whole canvas
  const near = (a: { x: number; y: number; w: number; h: number }, b: number[], what: string) => ok([a.x, a.y, a.w, a.h].every((v, i) => Math.abs(v - b[i]) < 1e-9), `${what}: ${JSON.stringify(a)}`);
  near(capWindowRect(960, 540, 1920, 1080), [0.25, 0.25, 0.5, 0.5], "half the canvas");
  near(capWindowRect(3840, 1080, 1920, 1080), [0, 0.25, 1, 0.5], "a wide one made smaller");
  near(capWindowRect(0, 0, 1920, 1080), [0, 0, 1, 1], "minimized");
});

test("recording: hotkeys are kept in one spelling, for scenes that are there, never twice", () => {
  // the spelling: modifiers in one order, KeyboardEvent.code names, short names read too
  ok(capNormCombo("shift+ctrl+r") === "Ctrl+Shift+KeyR", `order and key name (${capNormCombo("shift+ctrl+r")})`);
  ok(capNormCombo("Alt+1") === "Alt+Digit1" && capNormCombo("Meta+F5") === "Super+F5" && capNormCombo("Control+Numpad3") === "Ctrl+Numpad3", "digits, Win, numpad");
  ok(capNormCombo("F9") === "F9" && capNormCombo("Pause") === "Pause", "keys that type nothing may be alone");
  ok(capNormCombo("KeyR") === "" && capNormCombo("Space") === "" && capNormCombo("Shift") === "" && capNormCombo("Ctrl+Hyper+A") === "" && capNormCombo("Ctrl+Nope") === "" && capNormCombo(42) === "", "a letter alone, a modifier alone, unknown names");
  // a key press: nothing while only modifiers are held
  const ev = (code: string, m = "") => ({ code, ctrlKey: m.includes("c"), altKey: m.includes("a"), shiftKey: m.includes("s"), metaKey: m.includes("m") });
  ok(capComboOf(ev("ShiftLeft", "s")) === null && capComboOf(ev("KeyS", "cs")) === "Ctrl+Shift+KeyS" && capComboOf(ev("KeyS")) === "", "key presses");
  ok(capComboLabel("Ctrl+Super+Digit2") === "Ctrl+Win+2" && capComboLabel("Alt+ArrowUp") === "Alt+Up", `labels (${capComboLabel("Ctrl+Super+Digit2")})`);
  // saved settings: bad combos dropped, gone scenes dropped, a combo set twice kept once (record, stream, next, then scenes in order)
  const s = capNormalize({
    sources: [{ id: "s1", kind: "screen", index: 0 }],
    scenes: [
      { id: "a", name: "", layers: [{ id: "l1", kind: "screen", src: "s1" }] },
      { id: "b", name: "", layers: [] },
    ],
    hotkeys: { record: "ctrl+f9", stream: "Ctrl+F9", next: "x", scenes: { a: "Alt+1", b: "alt+1", gone: "Alt+3" } },
  });
  ok(s.hotkeys.record === "Ctrl+F9" && s.hotkeys.stream === "" && s.hotkeys.next === "", `record keeps its combo (${JSON.stringify(s.hotkeys)})`);
  ok(JSON.stringify(s.hotkeys.scenes) === JSON.stringify({ a: "Alt+Digit1" }), `scenes (${JSON.stringify(s.hotkeys.scenes)})`);
  ok(JSON.stringify(capNormalize({}).hotkeys) === JSON.stringify({ record: "", stream: "", next: "", scenes: {}, emo: {}, emote: {} }), "none by default");
  ok(JSON.stringify(capNormalize({ hotkeys: "junk" }).hotkeys.scenes) === "{}", "junk read as none");
  // setting one takes it from the action that had it; the list is what gets registered
  capSetHotkey(s.hotkeys, { kind: "scene", id: "b" }, "Ctrl+F9");
  ok((s.hotkeys.record as string) === "" && s.hotkeys.scenes.b === "Ctrl+F9", "moved to scene b");
  capSetHotkey(s.hotkeys, { kind: "next" }, "Ctrl+Shift+N");
  capSetHotkey(s.hotkeys, { kind: "scene", id: "a" }, "");
  const list = capHotkeyList(s);
  ok(JSON.stringify(list) === JSON.stringify([["Ctrl+Shift+KeyN", { kind: "next" }], ["Ctrl+F9", { kind: "scene", id: "b" }]]), `registered (${JSON.stringify(list)})`);
  // the avatar's expressions: their own combos, one taken from a scene that had it, junk ones dropped
  capSetHotkey(s.hotkeys, { kind: "emo", emo: "happy" }, "Ctrl+Alt+1");
  capSetHotkey(s.hotkeys, { kind: "emo", emo: "neutral" }, "Ctrl+F9");
  ok(s.hotkeys.scenes.b === undefined && s.hotkeys.emo.neutral === "Ctrl+F9", `taken from scene b (${JSON.stringify(s.hotkeys)})`);
  const list2 = capHotkeyList(s);
  ok(JSON.stringify(list2.slice(-2)) === JSON.stringify([["Ctrl+Alt+Digit1", { kind: "emo", emo: "happy" }], ["Ctrl+F9", { kind: "emo", emo: "neutral" }]]), `expressions registered (${JSON.stringify(list2)})`);
  ok(JSON.stringify(capNormalize({ hotkeys: { emo: { sad: "q", angry: "Shift+F2", bogus: "F3" } } }).hotkeys.emo) === JSON.stringify({ angry: "Shift+F2" }), "bad expression combos dropped");
  // the emotes too
  capSetHotkey(s.hotkeys, { kind: "emote", emote: "wave" }, "Ctrl+Alt+W");
  capSetHotkey(s.hotkeys, { kind: "emote", emote: "heart" }, "Ctrl+Alt+1");
  ok(s.hotkeys.emo.happy === undefined && s.hotkeys.emote.heart === "Ctrl+Alt+Digit1", `taken from an expression (${JSON.stringify(s.hotkeys)})`);
  ok(JSON.stringify(capHotkeyList(s).slice(-2)) === JSON.stringify([["Ctrl+Alt+KeyW", { kind: "emote", emote: "wave" }], ["Ctrl+Alt+Digit1", { kind: "emote", emote: "heart" }]]), "emotes registered");
  ok(JSON.stringify(capNormalize({ hotkeys: { emote: { bow: "F7", bogus: "F8" } } }).hotkeys.emote) === JSON.stringify({ bow: "F7" }), "bad emote combos dropped");
  // kept across a save and load
  const back = capNormalize(JSON.parse(JSON.stringify(s)));
  ok(JSON.stringify(back.hotkeys) === JSON.stringify(s.hotkeys), "saved and loaded");
});

test("recording: cropping a source, as OBS does with Alt", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  // a quarter off the left of a screen filling the canvas: the box's left edge moves in, the picture stays put
  const l = capNewLayer("screen", { src: "S", x: 0, y: 0, w: 1, h: 1 });
  capCropTo(l, [0.25, 0, 0, 0]);
  ok(near(l.x, 0.25) && near(l.w, 0.75) && near(l.h, 1) && l.crop?.[0] === 0.25, `left cut (${JSON.stringify(l)})`);
  // then the bottom half too, then back: the whole picture where it was
  capCropTo(l, [0.25, 0, 0, 0.5]);
  ok(near(l.h, 0.5) && near(l.y, 0), `bottom cut (${JSON.stringify(l)})`);
  capCropTo(l, [0, 0, 0, 0]);
  ok(near(l.x, 0) && near(l.w, 1) && near(l.h, 1) && l.crop === undefined, `uncropped (${JSON.stringify(l)})`);
  // too much: 2% stays; junk is no crop; text is never cropped
  const cut = capCleanCrop([0.7, -1, 0.7, "x"]);
  ok(near(cut[0], 0.7) && cut[1] === 0 && near(cut[2], 0.28) && cut[3] === 0, `too much (${JSON.stringify(cut)})`);
  const tx = capNewLayer("text", { x: 0.1, y: 0.1, w: 0.2, h: 0.1 });
  capCropTo(tx, [0.5, 0, 0, 0]);
  ok(tx.crop === undefined && tx.x === 0.1, "text is not cropped");
  // Alt on the right edge of a half-size picture: dragged in by 0.1 of the canvas, a fifth of the picture goes
  const im = capNewLayer("image", { path: "a.png", x: 0.2, y: 0.2, w: 0.5, h: 0.5 });
  const d = { id: im.id, handle: "e" as const, sx: 0.7, sy: 0.5, start: { x: 0.2, y: 0.2, w: 0.5, h: 0.5, size: 0, crop: [0, 0, 0, 0] as [number, number, number, number] }, guides: { x: [], y: [] } };
  capDragTo(im, d, 0.6, 0.5, 16 / 9, 0.01, false, true);
  ok(near(im.x, 0.2) && near(im.w, 0.4) && near(im.h, 0.5) && near(im.crop![2], 0.2), `Alt-dragged (${JSON.stringify(im)})`);
  // dragged back past where it began: no crop (it does not grow past the picture)
  capDragTo(im, d, 0.9, 0.5, 16 / 9, 0.01, false, true);
  ok(near(im.w, 0.5) && im.crop === undefined, `dragged back (${JSON.stringify(im)})`);
  // without Alt the same drag sizes it
  capDragTo(im, d, 0.6, 0.5, 16 / 9, 0.01, false, false);
  ok(near(im.w, 0.4) && im.crop === undefined, "sized without Alt");
  // the run gets the crop; it is saved and read back
  const sc = { id: "c", name: "", layers: [capNewLayer("screen", { src: "S", crop: [0.1, 0, 0, 0] })] };
  const r = capSceneRun(sc, { sources: ["S"], slots: [0], hud: false }, 1280, 720);
  ok(JSON.stringify(r.slots[0].crop) === "[0.1,0,0,0]", `the run's crop (${JSON.stringify(r.slots)})`);
  const back = capNormalize({ sources: [{ id: "S", kind: "screen", index: 0 }], scenes: [{ id: "c", name: "", layers: [{ id: "x", kind: "screen", src: "S", crop: [0.1, 0.2, 0, 0] }, { id: "y", kind: "text", crop: [0.1, 0, 0, 0] }] }] });
  ok(JSON.stringify(back.scenes[0].layers[0].crop) === "[0.1,0.2,0,0]" && back.scenes[0].layers[1].crop === undefined, `saved (${JSON.stringify(back.scenes[0].layers)})`);
});

// ---------------------------------------------------------------- the VTuber tab (vtuber/)

/** MediaPipe-like hand points (21, metres; x right, y down): fingers up, each joint bent by `bend` × 1.1 rad. */
function vtHand(bend: number): { x: number; y: number; z: number }[] {
  const p = [{ x: 0, y: 0, z: 0 }];
  const bases = [-0.035, -0.02, 0, 0.018, 0.034];
  for (let f = 0; f < 5; f++) {
    // the knuckle, then three bones going up from it in the line of wrist → knuckle, folding toward the camera
    const k = { x: bases[f], y: f === 0 ? -0.03 : -0.08, z: 0 };
    const len0 = Math.hypot(k.x, k.y);
    const dx = k.x / len0,
      dy = k.y / len0;
    p.push({ ...k });
    let { x, y, z } = k;
    for (let j = 1; j <= 3; j++) {
      const ang = bend * 1.1 * j;
      x += 0.025 * dx * Math.cos(ang);
      y += 0.025 * dy * Math.cos(ang);
      z -= 0.025 * Math.sin(ang);
      p.push({ x, y, z });
    }
  }
  return p;
}

function vtFaceFrame(t: number, yaw: number, blend: Record<string, number>): VtTrackFrame {
  const m = new THREE3.Matrix4().makeRotationFromEuler(new THREE3.Euler(0, yaw, 0, "YXZ"));
  m.setPosition(0, 0, -50);
  return { t, face: { blend, matrix: m.elements.slice(), points: [] }, hands: [], pose: null };
}

test("VTuber: One Euro calms jitter and follows a step", () => {
  const f = new OneEuro(1, 0.3);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.1;
  let varIn = 0,
    varOut = 0;
  for (let i = 0; i < 300; i++) {
    const v = 0.5 + rnd();
    const o = f.next(v, 1 / 30);
    if (i > 30) {
      varIn += (v - 0.5) ** 2;
      varOut += (o - 0.5) ** 2;
    }
  }
  below(varOut, varIn * 0.25, "filtered variance");
  for (let i = 0; i < 60; i++) f.next(1, 1 / 30);
  above(f.value, 0.95, "after a step");
});

test("VTuber: auto range makes a dim blink full, hold fades", () => {
  const r = new AutoRange(0.05, 0.6, 0.35);
  // in the dark the eye reads 0.05 open and only 0.42 shut
  let shut = 0;
  for (let i = 0; i < 200; i++) shut = r.next(i % 20 < 3 ? 0.42 : 0.05, 1 / 30);
  for (let i = 0; i < 2; i++) shut = r.next(0.42, 1 / 30);
  above(shut, 0.9, "a shut eye");
  below(r.next(0.05, 1 / 30), 0.05, "an open eye");
  const h = new Hold(0.3, 0.6);
  ok(h.weight(true, 0) === 1 && h.weight(false, 1) === 1 && h.weight(false, 1.2) === 1, "held");
  below(h.weight(false, 1.65), 0.6, "fading");
  ok(h.weight(false, 3) === 0, "gone");
});

test("VTuber: solver turns the head, mirrors, blinks and shapes the mouth", () => {
  const s = new VtSolver({ mirror: false, smooth: 0.2, linkEyes: false });
  for (let i = 0; i < 40; i++) {
    s.update(vtFaceFrame(i / 30, 0.4, { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.02, jawOpen: 0.7 }), i / 30);
    s.tick(1 / 30, i / 30);
  }
  // the first face is "straight ahead" only after calibration; without it the matrix's turn is the turn
  const st = s.tick(1 / 30, 40 / 30);
  above(st.yaw, 0.25, "yaw");
  above(st.blinkL, 0.6, "left blink");
  below(st.blinkR, 0.3, "right eye open");
  above(st.mouth.open, 0.5, "mouth open");
  const m = new VtSolver({ mirror: true, smooth: 0.2, linkEyes: false });
  for (let i = 0; i < 40; i++) {
    m.update(vtFaceFrame(i / 30, 0.4, { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.02, jawOpen: 0.7 }), i / 30);
    m.tick(1 / 30, i / 30);
  }
  const mt = m.tick(1 / 30, 40 / 30);
  below(mt.yaw, -0.25, "mirrored yaw");
  ok(mt.blinkR > 0.6 && mt.blinkL < 0.3, `mirrored blink ${mt.blinkL.toFixed(2)} ${mt.blinkR.toFixed(2)}`);
  const round = vtVisemes({ mouthFunnel: 0.7, mouthPucker: 0.5 }, 0.4);
  const wide = vtVisemes({ mouthStretchLeft: 0.5, mouthStretchRight: 0.5, mouthSmileLeft: 0.4, mouthSmileRight: 0.4 }, 0.4);
  ok(round.ou + round.oh > round.ee + round.ih, `round mouth ${JSON.stringify(round)}`);
  ok(wide.ee + wide.ih > wide.ou + wide.oh, `wide mouth ${JSON.stringify(wide)}`);
  // lost face: back to rest after a while
  for (let i = 0; i < 90; i++) {
    m.update({ t: 2 + i / 30, face: null, hands: [], pose: null }, 2 + i / 30);
    m.tick(1 / 30, 2 + i / 30);
  }
  // (within the idle drift's few degrees)
  below(Math.abs(m.tick(1 / 30, 5).yaw), 0.1, "rest yaw when lost");
});

test("VTuber: fingers bend, the hand is tracked", () => {
  const toV = (p: { x: number; y: number; z: number }) => new THREE3.Vector3(p.x, -p.y, -p.z);
  const open = vtCurls(vtHand(0).map(toV));
  const fist = vtCurls(vtHand(1).map(toV));
  below(Math.max(...open.slice(3)), 0.05, "open fingers");
  above(fist[4] + fist[7] + fist[10], 2.5, "fist middle joints");
  const s = new VtSolver({ mirror: false, smooth: 0.2 });
  const img = vtHand(0.5).map((p) => ({ x: 0.7 + p.x * 3, y: 0.6 + p.y * 3, z: p.z }));
  for (let i = 0; i < 20; i++) {
    s.update({ t: i / 30, face: null, hands: [{ label: "Left", score: 0.9, world: vtHand(0.5), image: img }], pose: null }, i / 30);
    s.tick(1 / 30, i / 30);
  }
  const st = s.tick(1 / 30, 20 / 30);
  above(st.handW.L + st.handW.R, 0.9, "a hand is tracked");
  const side = st.handW.L > st.handW.R ? "L" : "R";
  above(st.hands[side].curl[4], 0.3, "it bends");
});

test("VTuber: a fist's curled little finger stays in line (its sideways lean is the noise of a bone pointing into the palm)", () => {
  const toV = (p: { x: number; y: number; z: number }) => new THREE3.Vector3(p.x, -p.y, -p.z);
  const open = vtHand(0).map(toV);
  const os = vtSpread(open, vtPalmNormal(open, "L"), "L");
  above(Math.abs(os[4]), 0.3, `an open hand's little finger leans out (${os.map((v) => v.toFixed(2))})`);
  ok(os.every((v) => Math.abs(v) <= 0.45 + 1e-9), "within a hand's reach");
  // a fist with the index up; MediaPipe puts the curled little finger's middle joint a few millimetres to the side
  const fist = vtHand(1.3);
  const up = vtHand(0);
  for (let i = 5; i <= 8; i++) fist[i] = up[i];
  for (const dx of [0.006, -0.006]) {
    const p = fist.map((q, i) => (i === 18 ? { ...q, x: q.x + dx } : q)).map(toV);
    const s = vtSpread(p, vtPalmNormal(p, "L"), "L");
    below(Math.abs(s[4]), 0.1, `the curled little finger does not turn out (${s.map((v) => v.toFixed(2))})`);
    below(Math.abs(s[1] - os[1]), 0.02, `the raised index leans as an open one (${os[1].toFixed(2)})`);
  }
});

test("VTuber: two hands that touch on the camera touch on an avatar with long arms, with or without the body", () => {
  const A = 16 / 9;
  // a hand's points (metres; fingers up) and its picture as seen `mpp` metres per picture height away, its wrist at (x, y)
  // (a right hand is a left one mirrored)
  const hand = (label: "Left" | "Right", x: number, y: number, mpp: number) => {
    const w = vtHand(0.1).map((q) => (label === "Right" ? { ...q, x: -q.x } : q));
    return { label, score: 0.95, world: w, image: w.map((q) => ({ x: x + q.x / mpp / A, y: y + q.y / mpp, z: 0 })) };
  };
  // how big a hand looks says how near it is: as far as the shoulders, then twice as near
  const sh = { L: [1.05, 0.8] as [number, number], R: [0.73, 0.8] as [number, number], w: 0.32 };
  const far = vtHandFromPicture(hand("Left", 0.6, 0.35, 0.37 / 0.32), sh, A)!;
  const near = vtHandFromPicture(hand("Left", 0.6, 0.35, 0.37 / 0.32 / 2), sh, A)!;
  below(Math.abs(far.z), 0.05, `a hand as big as at the shoulders is as far (${far.toArray().map((v) => v.toFixed(2))})`);
  above(near.z, 0.8, `one twice as big is well in front (${near.toArray().map((v) => v.toFixed(2))})`);
  below(near.y, far.y, "and, nearer the camera, is lower than it looks");
  // a model whose arms are long for its shoulders (reach 2.1 shoulder widths; a person's is 1.6), in a T-pose
  const root = new THREE3.Group();
  const map = new Map<string, THREE3.Object3D>();
  const bone = (name: string, parent: THREE3.Object3D, x: number, y: number) => {
    const b = new THREE3.Bone();
    b.name = name;
    b.position.set(x, y, 0);
    parent.add(b);
    map.set(name, b);
    return b;
  };
  const hips = bone("hips", root, 0, 1);
  const chest = bone("chest", hips, 0, 0.4);
  bone("head", chest, 0, 0.25);
  for (const [s, k] of [
    ["left", 1],
    ["right", -1],
  ] as const) {
    const up = bone(`${s}UpperArm`, chest, 0.2 * k, 0.1);
    const lo = bone(`${s}LowerArm`, up, 0.45 * k, 0);
    bone(`${s}Hand`, lo, 0.4 * k, 0);
  }
  const drv = new VtDriver((n) => map.get(n), root);
  const face = vtFacePts({ cy: 0.33 });
  const img: Record<number, [number, number]> = { 11: [0.62, 0.62], 12: [0.38, 0.62], 13: [0.72, 0.8], 14: [0.28, 0.8], 15: [0.53, 0.55], 16: [0.47, 0.55] };
  const wld: Record<number, [number, number, number]> = { 11: [0.18, -0.45, 0], 12: [-0.18, -0.45, 0], 13: [0.27, -0.22, -0.05], 14: [-0.27, -0.22, -0.05], 15: [0.03, -0.35, -0.3], 16: [-0.03, -0.35, -0.3] };
  const pose = {
    image: Array.from({ length: 33 }, (_, i) => ({ x: img[i]?.[0] ?? 0.5, y: img[i]?.[1] ?? 0.5, z: 0, visibility: img[i] ? 0.95 : 0.1 })),
    world: Array.from({ length: 33 }, (_, i) => ({ x: wld[i]?.[0] ?? 0, y: wld[i]?.[1] ?? 0, z: wld[i]?.[2] ?? 0, visibility: img[i] ? 0.95 : 0.1 })),
  };
  const run = (p: typeof pose | null, mpp: number) => {
    const s = new VtSolver({ mirror: false, smooth: 0.2 });
    // held together: the wrists 8 cm apart, the thumbs between them touching
    const hands = [hand("Left", 0.5 + 0.04 / mpp / A, 0.55, mpp), hand("Right", 0.5 - 0.04 / mpp / A, 0.55, mpp)];
    ok(vtOneEach(hands).length === 2, "two hands held together are two");
    let st = s.tick(1 / 30, 0);
    for (let i = 1; i <= 60; i++) {
      s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands, pose: p }, i / 30);
      st = s.tick(1 / 30, i / 30);
    }
    drv.apply(st, 2, { neckShare: 0.35, arms: true, fingers: false, idle: false });
    const at = (n: string) => map.get(n)!.getWorldPosition(new THREE3.Vector3());
    return { l: at("leftHand"), r: at("rightHand"), sl: at("leftUpperArm"), sr: at("rightUpperArm") };
  };
  for (const [what, p, mpp] of [
    ["with the body", pose, 0.6],
    ["with no body, the hands near the camera", null, 0.35],
  ] as const) {
    const h = run(p, mpp);
    const sw = h.sl.distanceTo(h.sr);
    const apart = h.l.distanceTo(h.r) / sw;
    // (8 cm is 0.22 of a person's shoulders; this model's arms are a third longer for its own)
    below(apart, 0.4, `${what}: the hands meet (${apart.toFixed(2)} shoulder widths apart)`);
    above(h.l.x, h.r.x - 0.02 * sw, `${what}: and do not cross`);
    above(Math.min(h.l.z, h.r.z), 0.3 * sw, `${what}: in front of the chest (${h.l.toArray().map((v) => v.toFixed(2))})`);
  }
});

test("VTuber: an elbow MediaPipe guesses at the picture's bottom edge, a few centimetres elsewhere each frame, does not swing the arm", () => {
  const A = 16 / 9;
  const face = vtFacePts({ cy: 0.33 });
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  // the left hand up by the temple, its elbow on the bottom edge, unsure (as in a close seat)
  const frame = () => {
    const img: Record<number, [number, number, number]> = { 11: [0.62, 0.62, 0.95], 12: [0.38, 0.62, 0.95], 13: [0.72 + rnd() * 0.02, 0.99, 0.55], 15: [0.6 + rnd() * 0.004, 0.5, 0.9] };
    const wld: Record<number, [number, number, number]> = {
      11: [0.18, -0.45, 0],
      12: [-0.18, -0.45, 0],
      13: [0.27 + rnd() * 0.06, -0.15 + rnd() * 0.06, -0.05 + rnd() * 0.06],
      15: [0.15 + rnd() * 0.005, -0.5, -0.2],
    };
    return {
      image: Array.from({ length: 33 }, (_, i) => ({ x: img[i]?.[0] ?? 0.5, y: img[i]?.[1] ?? 0.5, z: 0, visibility: img[i]?.[2] ?? 0.1 })),
      world: Array.from({ length: 33 }, (_, i) => ({ x: wld[i]?.[0] ?? 0, y: wld[i]?.[1] ?? 0, z: wld[i]?.[2] ?? 0, visibility: img[i]?.[2] ?? 0.1 })),
    };
  };
  const s = new VtSolver({ mirror: false, smooth: 0.5 });
  let prev: { upper: THREE3.Vector3; hand: THREE3.Vector3 } | null = null;
  let swing = 0,
    slide = 0,
    w = 1;
  for (let i = 1; i <= 120; i++) {
    s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands: [], pose: frame() }, i / 30);
    const st = s.tick(1 / 30, i / 30);
    if (i > 40) {
      w = Math.min(w, st.armW.L);
      if (prev) {
        swing = Math.max(swing, st.arms.L.upper.angleTo(prev.upper));
        slide = Math.max(slide, st.arms.L.hand.distanceTo(prev.hand));
      }
      prev = { upper: st.arms.L.upper.clone(), hand: st.arms.L.hand.clone() };
    }
  }
  above(w, 0.9, "the arm is the body's");
  below(swing, 0.02, `the upper arm holds still (${swing.toFixed(3)} rad a frame at most)`);
  below(slide, 0.01, `and so does the hand (${slide.toFixed(4)} reaches a frame)`);
  below(prev!.upper.y, 0, `the elbow hangs below the shoulder (${prev!.upper.toArray().map((v) => v.toFixed(2))})`);
});

test("VTuber: bone names from other rigs", () => {
  const cases: [string, string][] = [
    ["mixamorig:Head", "head"],
    ["mixamorig:LeftForeArm", "leftLowerArm"],
    ["mixamorig:RightHandIndex2", "rightIndexIntermediate"],
    ["J_Bip_L_UpperArm", "leftUpperArm"],
    ["upper_arm.L", "leftUpperArm"],
    ["spine_03", "upperChest"],
  ];
  const bad = cases.filter(([n, want]) => vtGuessBone(n) !== want).map(([n, want]) => `${n} → ${vtGuessBone(n)} (want ${want})`);
  ok(!bad.length, bad.join("; "));
});

test("VTuber: the built-in VRM loads and its bones follow the tracking", async () => {
  const a = await vtLoad3D(await vtMannequin(), "NekoBot");
  ok(a.kind === "vrm", `kind ${a.kind}`);
  above(a.driver.found.length, 40, "bones found");
  const st = vtRest();
  const head = a.driver.bones.get("head")!.node;
  a.update(st, 1 / 30, 0, { neckShare: 0.35, arms: true, fingers: true, idle: false });
  const q0 = head.getWorldQuaternion(new THREE3.Quaternion());
  st.head.setFromEuler(new THREE3.Euler(0, 0.5, 0));
  st.blinkL = st.blinkR = 1;
  const fin = a.driver.bones.get("leftIndexProximal")!.node;
  const f0 = fin.quaternion.clone();
  st.hands.L.curl = st.hands.L.curl.map(() => 1.2);
  st.handW.L = 1;
  a.update(st, 1 / 30, 0, { neckShare: 0.35, arms: true, fingers: true, idle: false });
  const q1 = head.getWorldQuaternion(new THREE3.Quaternion());
  above(q0.angleTo(q1), 0.3, "the head turned");
  above(fin.quaternion.angleTo(f0), 0.5, "a finger bent");
  a.dispose();
});

test("VTuber: arms not tracked (or their tracking off) hang relaxed at the sides, never the VRM's T-pose", async () => {
  const e = new VtEngine();
  e.s = vtNormalize({ width: 160, height: 90, hands: false, body: false, fingers: false, idle: false });
  e.apply();
  await e.loadBuiltin("nekobot");
  e.draw();
  const d = e.avatar!.driver;
  const at = (n: string) => d.bones.get(n)!.node.getWorldPosition(new THREE3.Vector3());
  for (const s of ["left", "right"]) {
    const sh = at(`${s}UpperArm`),
      hd = at(`${s}Hand`);
    const len = sh.distanceTo(at(`${s}LowerArm`)) + at(`${s}LowerArm`).distanceTo(hd);
    above(sh.y - hd.y, 0.75 * len, `${s}: the hand well below the shoulder (${(sh.y - hd.y).toFixed(3)} of ${len.toFixed(3)})`);
    below(Math.abs(hd.x - sh.x), 0.45 * len, `${s}: close to the body, not out to the side`);
  }
  // the fingers a little curled, not the bind pose's flat hand
  const fin = d.bones.get("leftMiddleIntermediate")!;
  above(fin.node.quaternion.angleTo(fin.restLocal), 0.15, "a finger bent at rest");
  e.dispose();
});

test("VTuber: a hand lost lowers its arm smoothly, no snap", () => {
  const A = 16 / 9;
  const face = vtFacePts({ cy: 0.33 });
  const w = vtHand(0.1);
  // the left hand up beside the face, as big as at the shoulders' distance
  const hd = { label: "Left" as const, score: 0.95, world: w, image: w.map((q) => ({ x: 0.68 + q.x / (0.37 / 0.32) / A, y: 0.3 + q.y / (0.37 / 0.32), z: 0 })) };
  const s = new VtSolver({ mirror: false, smooth: 0.3 });
  let st = s.tick(1 / 30, 0);
  let t = 0;
  for (let i = 1; i <= 45; i++) {
    t = i / 30;
    s.update({ t, face: { blend: {}, matrix: null, points: face, aspect: A }, hands: [hd], pose: null }, t);
    st = s.tick(1 / 30, t);
  }
  const up = st.arms.L.hand.y;
  above(up, -0.3, `raised (${up.toFixed(2)})`);
  let prev = up,
    jump = 0;
  for (let i = 1; i <= 60; i++) {
    t += 1 / 30;
    s.update({ t, face: { blend: {}, matrix: null, points: face, aspect: A }, hands: [], pose: null }, t);
    st = s.tick(1 / 30, t);
    jump = Math.max(jump, Math.abs(st.arms.L.hand.y - prev));
    prev = st.arms.L.hand.y;
  }
  const rest = vtRest().arms.L.hand.y;
  below(Math.abs(prev - rest), 0.05, `down at rest after two seconds (${prev.toFixed(2)} vs ${rest.toFixed(2)})`);
  below(jump, 0.12, `in small steps (the largest ${jump.toFixed(3)} a frame)`);
});

test("VTuber: a held expression eases in over the camera's and back out", () => {
  const s = new VtSolver();
  let st = s.tick(1 / 60, 0);
  s.held = "surprised";
  st = s.tick(1 / 60, 1 / 60);
  below(st.emo.surprised, 0.3, `not a snap (${st.emo.surprised.toFixed(2)})`);
  for (let i = 2; i <= 60; i++) st = s.tick(1 / 60, i / 60);
  above(st.emo.surprised, 0.95, `in after a second (${st.emo.surprised.toFixed(2)})`);
  ok(st.emo.happy === 0 && st.emo.sad === 0, "the others stay out");
  s.held = null;
  for (let i = 61; i <= 120; i++) st = s.tick(1 / 60, i / 60);
  below(st.emo.surprised, 0.05, "and out again");
});

test("VTuber: with the face lost the head drifts a little and the eyes look about; tracked, neither", () => {
  const s = new VtSolver();
  const yaws: number[] = [],
    looks: number[] = [];
  let st = s.tick(1 / 30, 0);
  for (let i = 1; i <= 30 * 30; i++) {
    st = s.tick(1 / 30, i / 30);
    yaws.push(st.yaw);
    looks.push(st.lookX);
  }
  const span = (v: number[]) => Math.max(...v) - Math.min(...v);
  above(span(yaws), 0.04, `the head moves (${span(yaws).toFixed(3)} rad)`);
  below(Math.max(...yaws.map(Math.abs)), 0.1, "a few degrees at most (never builds up)");
  above(span(looks), 0.2, `the eyes glance about (${span(looks).toFixed(2)})`);
  // the head's turn and its yaw say the same
  const e = new THREE3.Euler().setFromQuaternion(st.head, "YXZ");
  below(Math.abs(e.y - st.yaw), 0.01, "the turn and the yaw agree");
  const off = new VtSolver({ idle: false });
  let o = off.tick(1 / 30, 0);
  for (let i = 1; i <= 300; i++) o = off.tick(1 / 30, i / 30);
  ok(o.yaw === 0 && o.lookX === 0, "off: still");
});

test("VTuber: hand gestures are known by their fingers (✌️ 🤘 👍), a half-open hand is none", () => {
  const V = (x = 0, y = 0, z = 0) => new THREE3.Vector3(x, y, z);
  const pts = Array.from({ length: 21 }, () => V());
  const c = (th: number, i: number, m: number, r: number, l: number) => [th, i, m, r, l].flatMap((b) => [b / 3, b / 3, b / 3]);
  ok(vtGestureOf(c(1.5, 0.2, 0.2, 2.4, 2.4), pts) === "peace", "peace");
  ok(vtGestureOf(c(1.5, 0.2, 2.4, 2.4, 0.3), pts) === "rock", "rock");
  ok(vtGestureOf(c(0.3, 0.3, 0.3, 0.3, 0.3), pts) === null, "an open hand: none");
  ok(vtGestureOf(c(1.5, 1.4, 1.4, 1.4, 1.4), pts) === null, "half open: none");
  // thumbs up: the thumb straight and pointing up above the fist
  const up = pts.map((p) => p.clone());
  up[2] = V(0, 0, 0);
  up[4] = V(0.005, 0.06, 0);
  up[5] = V(0.02, 0.0, 0);
  const tu = c(0.3, 2.4, 2.4, 2.4, 2.4);
  tu[1] = tu[2] = 0.05;
  ok(vtGestureOf(tu, up) === "thumbsUp", "thumbs up");
  const down = up.map((p) => p.clone());
  down[4] = V(0.005, -0.06, 0);
  ok(vtGestureOf(tu, down) === null, "thumb down is not up");
});

test("VTuber: a gesture's expression and a chat's last a while, a held one wins", () => {
  const s = new VtSolver({ idle: false });
  let st = s.tick(1 / 30, 0);
  s.flashEmo("happy", 3);
  for (let i = 1; i <= 45; i++) st = s.tick(1 / 30, i / 30);
  above(st.emo.happy, 0.9, `in (${st.emo.happy.toFixed(2)})`);
  s.held = "sad";
  for (let i = 46; i <= 80; i++) st = s.tick(1 / 30, i / 30);
  ok(st.emo.sad > 0.9 && st.emo.happy < 0.1, "the held one over it");
  s.held = null;
  for (let i = 81; i <= 150; i++) st = s.tick(1 / 30, i / 30);
  below(st.emo.happy, 0.05, "gone after its time");
});

test("VTuber: emotes ease in and out and move what they should", () => {
  for (const e of ["wave", "bow", "heart", "nod", "shake"] as const) {
    ok(vtEmotePose(e, -0.1).w === 0 && vtEmotePose(e, VT_EMOTE_LEN[e] + 0.01).w === 0, `${e}: nothing before or after`);
    above(vtEmotePose(e, VT_EMOTE_LEN[e] / 2).w, 0.95, `${e}: whole in the middle`);
    below(vtEmotePose(e, 0.05).w, 0.2, `${e}: eases in`);
  }
  const wave = vtEmotePose("wave", 1.2);
  above(wave.arms.R!.hand.y, 0.2, `wave: the right hand up (${wave.arms.R!.hand.y.toFixed(2)})`);
  ok(!wave.arms.L, "wave: the left arm left alone");
  const heart = vtEmotePose("heart", 1.4);
  const gap = heart.arms.L!.hand.distanceTo(heart.arms.R!.hand);
  below(gap, 0.35, `heart: the hands together (${gap.toFixed(2)})`);
  above(vtEmotePose("bow", 1.1).bodyPitch, 0.3, "bow: leans forward");
  // played by the solver over the pose, then the pose back
  const s = new VtSolver({ idle: false });
  let st = s.tick(1 / 30, 0);
  s.play("bow");
  let most = 0;
  for (let i = 1; i <= 90; i++) {
    st = s.tick(1 / 30, i / 30);
    most = Math.max(most, st.body.pitch);
    if (i === 30) ok(s.playing === "bow", "playing");
  }
  above(most, 0.25, `the body bowed (${most.toFixed(2)})`);
  below(Math.abs(st.body.pitch), 0.02, "and straight again");
  ok(s.playing === null, "done");
});

test("VTuber: away from the camera the avatar calms down or falls asleep, and wakes when the face is back", () => {
  const run = (away: "off" | "calm" | "sleep") => {
    const s = new VtSolver({ idle: false, away });
    let st = s.tick(1 / 30, 0);
    for (let i = 0; i <= 30; i++) {
      s.update(vtFaceFrame(i / 30, 0, {}), i / 30);
      st = s.tick(1 / 30, i / 30);
    }
    const mid = st;
    for (let i = 31; i <= 30 * 10; i++) st = s.tick(1 / 30, i / 30);
    const early = s.awayW;
    // (the eyes as open as they were in the last half second: while the face is away it blinks on a random timer)
    let open = 1;
    for (let i = 30 * 10 + 1; i <= 30 * 25; i++) {
      st = s.tick(1 / 30, i / 30);
      if (i > 30 * 25 - 15) open = Math.min(open, st.blinkL);
    }
    return { s, st, mid, early, open };
  };
  const off = run("off");
  ok(off.s.awayW === 0, "off: nothing");
  const calm = run("calm");
  ok(calm.early === 0, "not before 15 s");
  above(calm.s.awayW, 0.9, "calm after a while");
  above(calm.st.emo.relaxed, 0.6, `a calm face (${calm.st.emo.relaxed.toFixed(2)})`);
  below(calm.open, 0.3, "eyes open");
  const sleep = run("sleep");
  above(sleep.st.blinkL, 0.8, `asleep: eyes shut (${sleep.st.blinkL.toFixed(2)})`);
  below(sleep.st.pitch, -0.15, `the head down (${sleep.st.pitch.toFixed(2)})`);
  // the face back: awake within a couple of seconds
  const s = sleep.s;
  let st = sleep.st;
  for (let i = 0; i <= 60; i++) {
    const t = 25 + i / 30;
    s.update(vtFaceFrame(t, 0, {}), t);
    st = s.tick(1 / 30, t);
  }
  below(s.awayW, 0.1, `awake (${s.awayW.toFixed(2)})`);
  below(st.blinkL, 0.3, "eyes open again");
});

test("VTuber: Twitch chat lines become acts (commands, subs, bits), not too often", () => {
  const m = vtParseIrc("@badge-info=;display-name=Neko\\sFan;color=#FF0000 :nekofan!nekofan@nekofan.tmi.twitch.tv PRIVMSG #streamer :!wave hello")!;
  ok(m.command === "PRIVMSG" && m.channel === "streamer" && m.user === "nekofan" && m.tags["display-name"] === "Neko Fan", `parsed (${JSON.stringify(m)})`);
  const a = vtActOf(m)!;
  ok(a.emote === "wave" && a.who === "Neko Fan" && a.what === "!wave", `a wave (${JSON.stringify(a)})`);
  ok(vtActOf(vtParseIrc(":x!x@x PRIVMSG #s :!Сердце")!)?.emote === "heart", "Russian, any case");
  ok(vtActOf(vtParseIrc(":x!x@x PRIVMSG #s :wave")!) === null, "no ! no act");
  ok(vtActOf(vtParseIrc(":x!x@x PRIVMSG #s :!dance")!) === null, "unknown command");
  ok(vtActOf(vtParseIrc("@bits=100;display-name=B :b!b@b PRIVMSG #s :cheer100")!)?.emote === "heart", "bits");
  ok(vtActOf(vtParseIrc("@msg-id=sub;display-name=S :tmi.twitch.tv USERNOTICE #s :hi")!)?.emote === "heart", "a sub");
  ok(vtActOf(vtParseIrc("@msg-id=raid;msg-param-displayName=R :tmi.twitch.tv USERNOTICE #s")!)?.who === "R", "a raid");
  ok(vtActOf(vtParseIrc("@msg-id=announcement :tmi.twitch.tv USERNOTICE #s :x")!) === null, "other notices nothing");
  ok(vtParseIrc("") === null, "empty");
  const c = new VtCooldown(8, 2);
  ok(c.pass("!wave", 0), "first");
  ok(!c.pass("!heart", 1), "too soon after any");
  ok(c.pass("!heart", 2.5), "another later");
  ok(!c.pass("!wave", 5), "the same too soon");
  ok(c.pass("!wave", 8.5), "the same later");
});

test("VTuber: a busy computer makes the tracking lighter one step at a time", () => {
  const g = new VtPerfGuard(18, 6);
  ok(g.next(12, 0, { body: true, crop: true }) === null, "not at once");
  ok(g.next(12, 5, { body: true, crop: true }) === null, "not before the wait");
  ok(g.next(12, 6.1, { body: true, crop: true }) === "body", "the body model first");
  ok(g.next(12, 8, { body: false, crop: true }) === null, "a whole wait again");
  ok(g.next(12, 12.2, { body: false, crop: true }) === "crop", "then the close-up");
  ok(g.next(12, 30, { body: false, crop: false }) === null, "nothing more to do");
  ok(g.next(30, 31, { crop: true }) === null && g.next(12, 32, { crop: true }) === null && g.next(12, 37, { crop: true }) === null, "quick again: the wait starts over");
});

test("VTuber: presets keep the look, not this computer's camera and mic", () => {
  const cur = vtNormalize({ camera: "cam1", mic: "mic1", micFloor: 0.02, micFull: 0.3, chatOn: true, chatChannel: "me", framing: "head", zoom: 1.5 });
  const p = vtPresetOf("  Stream  ", cur);
  ok(p.name === "Stream" && p.s.camera === undefined && p.s.micFloor === undefined && p.s.chatChannel === undefined && p.s.framing === "head", `kept (${JSON.stringify(p)})`);
  const other = vtNormalize({ camera: "cam2", mic: "mic2", micFloor: 0.01, micFull: 0.2, framing: "full", zoom: 1 });
  const on = vtWithPreset(other, p);
  ok(on.framing === "head" && on.zoom === 1.5 && on.camera === "cam2" && on.mic === "mic2" && on.micFloor === 0.01, `put on (${on.framing} ${on.zoom} ${on.camera})`);
  ok(vtWithPreset(other, { name: "x", s: { zoom: 999 } as never }).zoom <= 5, "made whole");
  const list = vtNormalizePresets([p, { name: "Stream", s: {} }, { name: "" }, null, { name: "Game", s: { framing: "bust" } }]);
  ok(list.length === 2 && list[1].name === "Game", "bad and twice dropped");
  const again = vtPutPreset(list, vtPresetOf("Stream", other));
  ok(again.length === 2 && again[0].s.framing === "full", "the same name replaced in its place");
});

test("VTuber: things worn sit on their bone and move with it", () => {
  const props = vtNormalizeProps([{ src: "builtin:ears" }, { src: "builtin:nope" }, { src: "C:/x/hat.glb", bone: "bogus", scale: 99, color: "red" }, 5]);
  ok(props.length === 2 && props[0].bone === "head" && props[1].bone === "head" && props[1].scale === 10 && props[1].color === "#ffffff", `made whole (${JSON.stringify(props)})`);
  ok(vtNewProp("builtin:cup").bone === "rightHand", "a cup in the hand");
  const root = new THREE3.Group();
  root.scale.setScalar(2);
  const hips = new THREE3.Bone();
  const head = new THREE3.Bone();
  head.position.set(0, 0.7, 0);
  hips.add(head);
  root.add(hips);
  root.updateMatrixWorld(true);
  const obj = vtBuiltinProp("halo", "#ffcc00");
  vtFixProp(obj, { ...vtNewProp("builtin:halo"), x: 0, y: 1, z: 0, scale: 0.5 }, head, 0.2);
  ok(obj.parent === head, "under the head bone");
  const at = obj.getWorldPosition(new THREE3.Vector3());
  below(at.distanceTo(new THREE3.Vector3(0, 1.4 + 0.2, 0)), 1e-6, `a head size above it (${at.toArray().map((v) => v.toFixed(3))})`);
  below(Math.abs(obj.getWorldScale(new THREE3.Vector3()).x - 0.1), 1e-6, "its size in head sizes");
  head.rotation.z = Math.PI / 2;
  root.updateMatrixWorld(true);
  const moved = obj.getWorldPosition(new THREE3.Vector3());
  above(Math.abs(moved.x), 0.15, `moved with the head (${moved.x.toFixed(3)})`);
});

test("VTuber: hair bones swing behind a moving head and settle", () => {
  const root = new THREE3.Group();
  const head = new THREE3.Bone();
  head.name = "Head";
  root.add(head);
  let parent: THREE3.Object3D = head;
  const chain: THREE3.Bone[] = [];
  for (let i = 0; i < 4; i++) {
    const b = new THREE3.Bone();
    b.name = `Hair_${i}`;
    b.position.set(0, i ? -0.05 : 0.05, -0.05);
    parent.add(b);
    chain.push(b);
    parent = b;
  }
  const arm = new THREE3.Bone();
  arm.name = "LeftForearm";
  const hand = new THREE3.Bone();
  hand.position.y = 0.2;
  arm.add(hand);
  root.add(arm);
  const sp = new VtSprings(root, new Set([head]));
  ok(sp.count === 3, `the hair's joints, not the arm (${sp.count})`);
  // the head moves sideways quickly: the hair's tip lags behind
  const tip = () => chain[3].getWorldPosition(new THREE3.Vector3());
  const rest = tip().x;
  for (let i = 1; i <= 6; i++) {
    head.position.x = i * 0.03;
    root.updateMatrixWorld(true);
    sp.step(1 / 60);
  }
  below(tip().x - head.position.x, rest - 0.01, `the tip behind (${(tip().x - head.position.x).toFixed(3)})`);
  for (let i = 0; i < 600; i++) sp.step(1 / 60);
  below(Math.abs(tip().x - head.position.x - rest), 0.01, "settled where it hangs");
  sp.reset();
  ok(chain.every((b) => b.quaternion.angleTo(new THREE3.Quaternion()) < 1e-6), "reset to rest");
});

test("VTuber: the lip-sync check finds the room's silence and the voice", () => {
  const silent = Array.from({ length: 40 }, (_, i) => 0.004 + (i % 5) * 0.001);
  const voiced = [...Array.from({ length: 20 }, () => 0.005), ...Array.from({ length: 80 }, (_, i) => 0.05 + (i % 10) * 0.01)];
  const got = vtMicLevels(silent, voiced)!;
  ok(!!got && got.floor > 0.007 && got.floor < 0.02, `silence a little above the room (${got?.floor})`);
  ok(got.full > 0.08 && got.full < 0.15, `a full voice (${got?.full})`);
  ok(vtMicLevels(silent, silent) === null, "no voice: nothing");
  const n = vtNormalize({ micFloor: 0.1, micFull: 0.05, away: "bogus" as never, chatChannel: "x".repeat(200), props: [{ src: "builtin:ears" }] as never });
  ok(n.micFull >= n.micFloor * 2 && n.away === "calm" && n.chatChannel.length <= 64 && n.props.length === 1, `settings made whole (${n.micFloor} ${n.micFull} ${n.away})`);
});

test("VTuber: the engine puts things on a 3D model, again when the model changes", async () => {
  const e = new VtEngine();
  e.s = vtNormalize({ width: 160, height: 90, idle: false, props: [vtNewProp("builtin:ears", "a"), { ...vtNewProp("builtin:cup", "b"), on: false }] });
  e.apply();
  await e.loadBuiltin("nekobot");
  await e.syncProps();
  const head = e.avatar!.bone("head")!;
  const ears = head.children.find((c) => c.name === "prop:ears");
  ok(!!ears, "the ears on the head");
  let n = 0;
  e.avatar!.scene.traverse((o) => void (o.name.startsWith("prop:") && n++));
  ok(n === 1, `the hidden one not built (${n})`);
  // moved by a slider: the same object, placed again
  e.s.props = e.s.props.map((p) => (p.id === "a" ? { ...p, y: 2 } : p));
  const y0 = ears!.position.y;
  await e.syncProps();
  ok(head.children.includes(ears!) && ears!.position.y > y0, "placed again, not built again");
  e.draw();
  e.dispose();
});

test("VTuber: MMD bones are known by their Japanese names (as Blender and the FBX loader leave them)", () => {
  const cases: [string, string | null | undefined][] = [
    ["腕.L", "leftUpperArm"],
    ["腕L", "leftUpperArm"], // the FBX loader drops the dot
    ["左腕", "leftUpperArm"],
    ["ひじ_R", "rightLowerArm"],
    ["手首.R", "rightHand"],
    ["肩.L", "leftShoulder"],
    ["目.L", "leftEye"],
    ["人指１.R", "rightIndexProximal"],
    ["人差指3.L", "leftIndexDistal"],
    ["親指０.L", "leftThumbMetacarpal"],
    ["小指２.R", "rightLittleIntermediate"],
    ["下半身", "hips"],
    ["上半身", "spine"],
    ["上半身2", "chest"],
    ["首", "neck"],
    ["頭", "head"],
    ["腕捩.L", null], // a twist bone: not an arm
    ["_dummy_腕.L", null],
    ["センター", null],
    ["LeftArm", undefined], // not MMD: the usual guess
  ];
  const bad = cases.filter(([n, want]) => vtMmdBone(n) !== want).map(([n, want]) => `${n} → ${vtMmdBone(n)} (want ${want})`);
  ok(!bad.length, bad.join("; "));
  ok(vtGuessBone("腕L") === "leftUpperArm" && vtGuessBone("mixamorigLeftArm") === "leftUpperArm", "guessBone reads both");
});

test("VTuber: MMD morphs drive the face, and Blender's copy of a morph is not driven twice", () => {
  const geo = new THREE3.BufferGeometry();
  geo.setAttribute("position", new THREE3.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const names = ["まばたき", "ウィンク２", "ｳｨﾝｸ２右", "あ", "あ.001", "にこり", "上"];
  geo.morphAttributes.position = names.map(() => new THREE3.Float32BufferAttribute(new Float32Array(9), 3));
  const mesh = new THREE3.Mesh(geo, new THREE3.MeshBasicMaterial());
  mesh.updateMorphTargets();
  mesh.morphTargetDictionary = Object.fromEntries(names.map((n, i) => [n, i]));
  const root = new THREE3.Group();
  root.add(mesh);
  const a = vtGltfAvatar(root, "mmd");
  const st = vtRest();
  st.blinkL = 1;
  st.mouth.aa = 1;
  st.emo.happy = 0.5;
  st.browUp = 0.7;
  a.update(st, 1 / 30, 0, { neckShare: 0.35, arms: false, fingers: false, idle: false });
  const v = (n: string) => mesh.morphTargetInfluences![names.indexOf(n)];
  ok(v("ウィンク２") === 1 && v("ｳｨﾝｸ２右") === 0, `one eye shut (${v("ウィンク２")}, ${v("ｳｨﾝｸ２右")})`);
  ok(v("あ") === 1 && v("あ.001") === 0, `"あ" once (${v("あ")}, ${v("あ.001")})`);
  ok(Math.abs(v("にこり") - 0.5) < 1e-6 && Math.abs(v("上") - 0.7) < 1e-6, `smile ${v("にこり")}, brows ${v("上")}`);
  a.dispose();
});

test("VTuber: an FBX's pictures go to the materials they fit, can be changed by hand and are kept; its lamps are left out", async () => {
  ok(vtGroupOf("hair_MikuAp2-.png") === "hair" && vtGroupOf("ドリル") === "hair" && vtGroupOf("CRM_TE_000_hai_00") === "hair", "hair");
  ok(vtGroupOf("face2-4.png") === "face" && vtGroupOf("目縁") === "face" && vtGroupOf("Inner Mouth") === "face", "face");
  ok(vtGroupOf("服") === "body" && vtGroupOf("Normal Hands") === "body" && vtGroupOf("tdatest5-") === null, "body, and a name that says nothing");
  above(vtFitScore(0.6, "Main Hair", "x_hai_00.png"), vtFitScore(0.9, "Main Hair", "x_fac_00.png"), "the name outweighs a little more cover");
  // two pictures, each painted on one half; two materials, each drawn from one half
  const pic = (left: boolean) => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d")!;
    g.fillStyle = "#c33";
    g.fillRect(left ? 0 : 32, 0, 32, 64);
    return c.toDataURL();
  };
  const quad = (u0: number) => {
    const geo = new THREE3.BufferGeometry();
    geo.setAttribute("position", new THREE3.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0], 3));
    // in the second tile (u + 1): read as the first
    geo.setAttribute("uv", new THREE3.Float32BufferAttribute([u0, 0.1, u0 + 0.3, 0.1, u0, 0.9, u0 + 0.3, 0.9, u0, 0.9, u0 + 0.3, 0.1].map((x, i) => (i % 2 ? x : x + 1)), 2));
    return geo;
  };
  const root = new THREE3.Group();
  const ma = new THREE3.MeshPhongMaterial({ name: "partA" });
  // a recoloured part: its picture multiplied by its colour, as in Blender
  const mb = new THREE3.MeshPhongMaterial({ name: "partB.001", color: 0x808080 });
  const ca = new THREE3.Mesh(quad(0.05), ma);
  const cb = new THREE3.Mesh(quad(0.6), mb);
  root.add(ca, cb, new THREE3.PointLight(0xffffff, 1000), new THREE3.PerspectiveCamera());
  vtWithoutLamps(root);
  ok(root.children.length === 2, `the lamp and the camera left out (${root.children.length})`);
  const d = await vtDressModel(root, [
    { name: "left.png", url: pic(true) },
    { name: "right.png", url: pic(false) },
    { name: "body_normal.png", url: pic(true) },
  ]);
  ok(d.pics.join() === "left.png,right.png", `colour pictures only: ${d.pics.join()}`);
  ok(d.parts.map((p) => p.name).join() === "partA,partB", `parts ${d.parts.map((p) => p.name).join()}`);
  ok(d.picOf(0) === 0 && d.picOf(1) === 1, `each material its own half (${d.picOf(0)}, ${d.picOf(1)})`);
  const mat = (m: THREE3.Mesh) => m.material as THREE3.Material as THREE3.MeshToonMaterial;
  ok(mat(ca).type === "MeshToonMaterial" && mat(ca).map!.wrapS === THREE3.RepeatWrapping, "cel-shaded; tiles repeat");
  ok(d.colorOf(1) === "#808080" && d.colorOf(0) === "#ffffff", `the file's colours kept (${d.colorOf(0)}, ${d.colorOf(1)})`);
  // changed by hand, kept, and put back on the next load
  d.setPic(0, -1);
  d.setColor(1, "#ff0000");
  ok(mat(ca).map === null && mat(ca).alphaTest === 0, "no picture: no cut-out either");
  const c = vtChoiceOf(d);
  ok(JSON.stringify(c) === JSON.stringify({ partA: { pic: "" }, partB: { color: "#ff0000" } }), JSON.stringify(c));
  d.setPic(0, d.parts[0].auto);
  d.setColor(1, d.parts[1].color0);
  ok(!Object.keys(vtChoiceOf(d)).length, "as found: nothing to keep");
  vtApplyChoice(d, { ...c, partB: { pic: "gone.png", color: "#00ff00" } });
  ok(d.picOf(0) === -1 && d.picOf(1) === 1 && d.colorOf(1) === "#00ff00", "put back (a picture no longer there left as found)");
  d.dispose();
});

test("VTuber: the avatar's picture has a transparent background", async () => {
  const e = new VtEngine();
  e.s = vtNormalize({ width: 320, height: 180, background: "transparent", framing: "bust", idle: false });
  e.apply();
  await e.loadBuiltin("nekobot");
  e.draw();
  let f = e.avatarFrame();
  ok(f.w === 320 && f.h === 180 && f.rgba.length === 320 * 180 * 4, "size");
  const a = (x: number, y: number) => f.rgba[(y * f.w + x) * 4 + 3];
  ok(a(2, 2) === 0, `corner alpha ${a(2, 2)}`);
  above(a(160, 120), 200, "the body is solid");
  await e.loadBuiltin("neko");
  e.draw();
  f = e.avatarFrame();
  ok(a(2, 2) === 0, "2D corner");
  above(a(160, 100), 200, "2D face solid");
  e.dispose();
});

test("VTuber: layer names find the puppet's parts", () => {
  const cases: [string, string, string | null, string | null][] = [
    ["Eye L", "eye", "L", null],
    ["Eye R closed", "eyeClosed", "R", null],
    ["глаз левый закрыт", "eyeClosed", "L", null],
    ["Зрачок П", "pupil", "R", null],
    ["Head/Brow_R", "brow", "R", null],
    ["Mouth A", "mouth", null, "aa"],
    ["рот о", "mouth", null, "oh"],
    ["Mouth open", "mouth", null, "open"],
    ["mouth", "mouth", null, "closed"],
    ["Hair back", "hairBack", null, null],
    ["Волосы спереди", "hairFront", null, null],
    ["Ear L", "ear", "L", null],
    ["Тело", "body", null, null],
    ["Hand R", "hand", "R", null],
    ["Arm L", "arm", "L", null],
    ["Рукав П", "arm", "R", null],
    ["Рука Л", "hand", "L", null],
    ["хвост", "tail", null, null],
  ];
  const bad = cases
    .map(([n, part, side, v]) => {
      const r = vtRoleOf(n);
      return !r || r.part !== part || (side !== null && r.side !== side) || (v !== null && r.variant !== v) ? `${n} → ${JSON.stringify(r)}` : "";
    })
    .filter(Boolean);
  ok(!bad.length, bad.join("; "));
  const p = vtNeko();
  const parts = new Set(p.layers.map((l) => l.role.part));
  for (const want of ["eye", "eyeClosed", "pupil", "brow", "mouth", "hairFront", "hairBack", "ear", "body", "arm", "hand", "tail"]) ok(parts.has(want as never), `Neko has ${want}`);
  ok(p.layers.filter((l) => l.onHead).length >= 12, "head parts");
});

test("VTuber: the puppet blinks and opens its mouth", () => {
  const p = vtNeko();
  const rig = new VtPuppetRig(p);
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  const shot = (st: ReturnType<typeof vtRest>) => {
    g.clearRect(0, 0, c.width, c.height);
    rig.draw(g, st, 0, 1 / 30, { motion: 1, hairPhysics: false, idle: false });
    return g.getImageData(0, 0, c.width, c.height).data;
  };
  const eyeBox = p.layers.find((l) => l.role.part === "eye")!.box;
  const diff = (a: Uint8ClampedArray, b: Uint8ClampedArray, box: { x: number; y: number; w: number; h: number }) => {
    let n = 0;
    for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (Math.abs(a[(y * c.width + x) * 4] - b[(y * c.width + x) * 4]) > 30) n++;
    return n / (box.w * box.h);
  };
  const st = vtRest();
  const open = shot(st);
  st.blinkL = st.blinkR = 1;
  const shut = shot(st);
  above(diff(open, shut, eyeBox), 0.2, "eyes changed when shut");
  st.blinkL = st.blinkR = 0;
  st.mouth = { open: 0.8, aa: 0.8, ih: 0, ou: 0, ee: 0, oh: 0 };
  const talk = shot(st);
  const mBox = p.layers.find((l) => l.role.part === "mouth" && l.role.variant === "aa")!.box;
  above(diff(open, talk, mBox), 0.2, "the mouth opened");
});

test("VTuber: the puppet's arm reaches for a raised hand, and the framing stands on the frame's foot", () => {
  const p = vtNeko();
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  // the highest drawn pixel of the person's right hand's side (the screen's left half, below the chin)
  const topOfLeft = (st: ReturnType<typeof vtRest>) => {
    const rig = new VtPuppetRig(p);
    for (let i = 0; i < 30; i++) {
      g.clearRect(0, 0, c.width, c.height);
      rig.draw(g, st, i / 30, 1 / 30, { motion: 1, hairPhysics: false, idle: false });
    }
    const d = g.getImageData(0, 0, 200, c.height).data;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < 200; x++) if (d[(y * 200 + x) * 4 + 3] > 128) return y;
    return c.height;
  };
  const rest = vtRest();
  const up = vtRest();
  up.handW.R = 1;
  up.hands.R.at = [0.25, 0.3];
  const y0 = topOfLeft(rest),
    y1 = topOfLeft(up);
  above(y0 - y1, 200, `the sleeve went up (${y0} → ${y1})`);
  const arm = p.layers.find((l) => l.role.part === "arm" && l.role.side === "R");
  const hand = p.layers.find((l) => l.role.part === "hand" && l.role.side === "R");
  ok(!!arm && !!hand && hand.visible, "Neko's arm and visible hand");
  for (const fr of ["bust", "full"] as const) {
    const v = vtPuppetView(p, fr);
    ok(Math.abs(v.x + v.w / 2 - p.pivot.x) <= 1, `${fr}: centred on the head`);
    ok(v.y <= p.head.y - p.head.h * 0.3, `${fr}: the ears in view`);
  }
  ok(vtPuppetView(p, "full").bottom, "the whole picture stands on the frame's foot");
  const head = vtPuppetView(p, "head");
  ok(!head.bottom && head.h < vtPuppetView(p, "bust").h, "the head framing is closer");
});

test("VTuber: low-light levels and the microphone's mouth", () => {
  const dark = new Uint32Array(256);
  for (let i = 5; i < 60; i++) dark[i] = 100;
  const l = vtLevels(dark, "auto");
  ok(l.hi < 0.3 && l.lo < 0.05, `dark levels ${JSON.stringify(l)}`);
  above(vtLut(l)[40], 150, "a dark middle lifted");
  // a dark room with a lamp in it: the range is full, so the middle is lifted by the gamma
  const lamp = Uint32Array.from(dark);
  for (let i = 240; i < 256; i++) lamp[i] = 30;
  const lm = vtLevels(lamp, "auto");
  ok(lm.gamma < 0.8, `lamp levels ${JSON.stringify(lm)}`);
  above(vtLut(lm)[40], 90, "lifted under a lamp");
  const lit = new Uint32Array(256);
  for (let i = 10; i < 245; i++) lit[i] = 10;
  const ll = vtLevels(lit, "auto");
  ok(ll.lo === 0 && ll.hi === 1 && ll.gamma === 1, `lit is left alone ${JSON.stringify(ll)}`);
  ok(vtLevelOf(new Float32Array(512)) === 0, "silence");
  const loud = Float32Array.from({ length: 512 }, (_, i) => 0.3 * Math.sin(i / 3));
  above(vtLevelOf(loud), 0.9, "loud");
  // energy high in the spectrum: a wide "ee"
  const bins = new Float32Array(512);
  for (let i = 0; i < 512; i++) {
    const hz = (i * 24000) / 512;
    bins[i] = hz > 1800 && hz < 3500 ? 1 : 0.05;
  }
  const m = vtMicVisemes(bins, 48000, 0.8);
  ok(m.ee + m.ih > m.ou + m.oh, `mic visemes ${JSON.stringify(m)}`);
  // auto: a lost face takes the microphone's mouth
  const mixed = vtMixMouth({ open: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }, m, "auto", 0);
  above(mixed.open, 0.7, "mic mouth when the face is lost");
});

test("VTuber: an avatar source in the Record tab", () => {
  const s = capNormalize({
    sources: [
      { id: "S", kind: "screen", index: 0 },
      { id: "A", kind: "avatar", mode: "720x720" },
    ],
    scenes: [{ id: "c", name: "", layers: [{ id: "x", kind: "screen", src: "S" }, { id: "y", kind: "avatar", src: "A", x: 0.6, y: 0.4, w: 0.3, h: 0.6 }] }],
  });
  ok(s.sources.some((x) => x.kind === "avatar") && s.scenes[0].layers.some((l) => l.kind === "avatar" && l.src === "A"), "kept");
  ok(capUsable(s.sources[1], null), "usable");
  const c = capBuildConfig(s, { screens: [{ index: 0, width: 1920, height: 1080, thumb: "" }], cameras: [], mics: [], speakers: [] }, { record: null, streams: [] }, []);
  const av = c.sources.find((x) => x.kind === "avatar");
  ok(!!av && av.kind === "avatar" && av.width === 720 && av.height === 720, `run source ${JSON.stringify(c.sources)}`);
  ok(c.slots.length === 2, `slots ${JSON.stringify(c.slots)}`);
  const l = capNewLayer("avatar");
  ok(l.w > 0 && l.h > 0 && l.x + l.w <= 1, "a new avatar layer fits");
});

/**
 * A made-up face's 478 points in a 16:9 picture: the middle at (cx, cy) (0…1), `s` its size (1 ≈ a face a fifth of
 * the picture tall), the irises `gx` eye widths toward +x, the lids `open` (gap over eye width), the lips `gap` (over
 * the eyes' distance) and `width`.
 */
test("VTuber: a whole-body model's answer (RTMW's rows, ViTPose's heatmaps) read back as places in the camera's picture", () => {
  // SimCC: two points, rows of 8 bins across and 6 down, 2 bins a pixel; the score is the less sure row's
  const sx = new Float32Array(16),
    sy = new Float32Array(12);
  sx[5] = 0.9;
  sy[3] = 0.7;
  sx[8 + 1] = 0.2;
  sy[6 + 4] = 0.6;
  const p = vtDecodeSimcc(sx, sy, 2, 2);
  ok(p[0] === 2.5 && p[1] === 1.5 && Math.abs(p[2] - 0.7) < 1e-6, `point 0 at (2.5, 1.5) sure 0.7: ${Array.from(p.slice(0, 3))}`);
  ok(p[3] === 0.5 && p[4] === 2 && Math.abs(p[5] - 0.2) < 1e-6, `point 1 at (0.5, 2) sure 0.2: ${Array.from(p.slice(3))}`);
  // a heatmap 8 × 6 (a quarter of the model's picture): the peak at (3, 2), its right neighbour higher than its left
  const hm = new Float32Array(48);
  hm[2 * 8 + 3] = 0.8;
  hm[2 * 8 + 4] = 0.5;
  hm[2 * 8 + 2] = 0.1;
  const q = vtDecodeHeatmap(hm, 1, 8, 6, 4);
  ok(Math.abs(q[0] - 14.5) < 1e-6 && Math.abs(q[1] - 9.5) < 1e-6 && Math.abs(q[2] - 0.8) < 1e-6, `the peak a quarter cell right: ${Array.from(q)}`);
  // the model's middle is the cut's middle; RTMW-x's score 1.8 is halfway between its unsure 0.8 and sure 2.8
  const x = vtWholeModels.find((m) => m.key === "rtmw-x")!;
  const r = vtFromCut(new Float32Array([x.w / 2 - 0.5, x.h / 2 - 0.5, 1.8]), { x: 100, y: 50, w: 300, h: 400 }, x, 1000, 500);
  ok(Math.abs(r[0] - 0.25) < 1e-6 && Math.abs(r[1] - 0.5) < 1e-6 && Math.abs(r[2] - 0.5) < 1e-6, `in the picture (0.25, 0.5) half sure: ${Array.from(r)}`);
});

test("VTuber: where a whole-body model looks holds still while the body moves a little in it, and follows it when it moves far", () => {
  const box: [number, number, number, number] = [0.4, 0.2, 0.6, 0.8];
  const c = vtNextCut(null, null, [box], 1280, 720, 0.75)!;
  below(Math.abs(c.w / c.h - 0.75), 1e-6, "the model's shape");
  ok(c.x <= 512 && c.x + c.w >= 768 && c.y <= 144 && c.y + c.h >= 576, `the body inside it (${JSON.stringify(c)})`);
  const nudge: [number, number, number, number] = [0.405, 0.205, 0.605, 0.805];
  ok(vtNextCut(c, null, [nudge], 1280, 720, 0.75) === c, "a few pixels: the same cut");
  const far: [number, number, number, number] = [0.6, 0.2, 0.8, 0.8];
  const d = vtNextCut(c, null, [far], 1280, 720, 0.75)!;
  const moved = d.x + d.w / 2 - (c.x + c.w / 2);
  ok(moved > 0.2 * 256 && moved < 256, `a fifth of the picture: it goes most of the way (${moved.toFixed(0)} of 256 px)`);
  ok(vtNextCut(null, null, [], 1280, 720, 0.75) === null, "nothing to go by: no cut");
});

test("VTuber: a whole-body model's flat points get depth from the bones' lengths, and the arm reaching at the camera reaches", () => {
  const A = 16 / 9;
  // the person's left forearm pointing at the camera (short in the picture), the right one across the chest (full length)
  const at: Record<number, [number, number]> = {
    5: [0.62, 0.62],
    6: [0.38, 0.62],
    7: [0.67, 0.92],
    8: [0.33, 0.85],
    9: [0.67, 0.82],
    10: [0.51, 0.85],
  };
  const pts = new Float32Array(133 * 3);
  for (const [i, [x, y]] of Object.entries(at)) pts.set([x, y, 1], Number(i) * 3);
  const P = vtWholeToPose(pts, A);
  ok(Math.abs(P.image[11].x - 0.62) < 1e-6 && Math.abs(P.image[12].x - 0.38) < 1e-6 && Math.abs(P.image[15].y - 0.82) < 1e-6, "COCO's left shoulder is MediaPipe's 11, its wrists 15 and 16");
  below(Math.abs(Math.hypot(P.world[11].x - P.world[12].x, P.world[11].y - P.world[12].y) - 0.37), 0.01, "the shoulders a person's width apart (metres)");
  const lz = P.world[15].z - P.world[13].z,
    rz = P.world[16].z - P.world[14].z;
  below(lz, -0.2, `the short forearm points at the camera (${lz.toFixed(3)} m)`);
  below(Math.abs(rz), 0.01, `the full-length one lies across (${rz.toFixed(3)} m)`);
  ok(P.image[2].visibility === 0 && P.image[23].visibility === 0, "points it did not see are not there");
  // the solver: the left hand well in front of the right
  const s = new VtSolver({ mirror: false, smooth: 0.2 });
  const face = vtFacePts({ cy: 0.33 });
  let st = s.tick(1 / 30, 0);
  for (let i = 1; i <= 40; i++) {
    s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands: [], pose: P }, i / 30);
    st = s.tick(1 / 30, i / 30);
  }
  above(Math.min(st.armW.L, st.armW.R), 0.9, "both arms are the body's");
  above(st.arms.L.hand.z - st.arms.R.hand.z, 0.25, `the left hand in front (${st.arms.L.hand.z.toFixed(2)} vs ${st.arms.R.hand.z.toFixed(2)} reaches)`);
});

function vtFacePts(o: { cx?: number; cy?: number; s?: number; gx?: number; open?: number; gap?: number; width?: number } = {}): VtLm[] {
  const { cx = 0.5, cy = 0.5, s = 1, gx = 0, open = 0.3, gap = 0, width = 0.8 } = o;
  const A = 16 / 9;
  // square units (picture heights) around the middle, to the picture's 0…1
  const P = (x: number, y: number): VtLm => ({ x: cx + (x * s) / A, y: cy + y * s, z: 0 });
  const pts: VtLm[] = [];
  for (let i = 0; i < 478; i++) {
    const a = (i / 478) * Math.PI * 2;
    pts.push(P(Math.cos(a) * 0.09, Math.sin(a) * 0.11));
  }
  const eye = (e: { a: number; b: number; top: number; bot: number; iris: number }, x0: number, x1: number) => {
    pts[e.a] = P(x0, -0.02);
    pts[e.b] = P(x1, -0.02);
    const mx = (x0 + x1) / 2,
      w = Math.abs(x1 - x0);
    pts[e.top] = P(mx, -0.02 - (open * w) / 2);
    pts[e.bot] = P(mx, -0.02 + (open * w) / 2);
    pts[e.iris] = P(mx + gx * w, -0.02);
  };
  eye(VT_EYE_R, -0.06, -0.025);
  eye(VT_EYE_L, 0.025, 0.06);
  const ipd = 0.12;
  pts[1] = P(0, 0.02);
  pts[13] = P(0, 0.06 - (gap * ipd) / 2);
  pts[14] = P(0, 0.06 + (gap * ipd) / 2);
  pts[61] = P((-width * ipd) / 2, 0.06);
  pts[291] = P((width * ipd) / 2, 0.06);
  return pts;
}

test("VTuber: a body made of a raised hand is not believed; a real one is", () => {
  const face = vtFacePts();
  const A = 16 / 9;
  const pose = (pts: Record<number, [number, number]>, world: Record<number, [number, number, number]>) => ({
    image: Array.from({ length: 33 }, (_, i) => ({ x: pts[i]?.[0] ?? 0.5, y: pts[i]?.[1] ?? 0.5, z: 0, visibility: pts[i] ? 0.9 : 0.1 })),
    world: Array.from({ length: 33 }, (_, i) => ({ x: world[i]?.[0] ?? 0, y: world[i]?.[1] ?? 0, z: world[i]?.[2] ?? 0, visibility: world[i] ? 0.9 : 0.1 })),
  });
  // a hand up by the face, its bones' picture 0.68–0.82 across, 0.2–0.42 down
  const handImg = Array.from({ length: 21 }, (_, i) => ({ x: 0.68 + ((i * 7) % 15) / 100, y: 0.2 + ((i * 11) % 23) / 100, z: 0 }));
  const hand = { label: "Left" as const, score: 0.9, world: vtHand(0.2), image: handImg };
  // MediaPipe's guess with the body out of view: shoulders and elbows on the hand, crooked
  const fake = pose(
    { 11: [0.72, 0.3], 12: [0.79, 0.36], 13: [0.7, 0.25], 14: [0.8, 0.4], 15: [0.74, 0.22], 16: [0.77, 0.3] },
    { 11: [0.2, 0.3, 0], 12: [-0.1, -0.2, 0.3], 13: [0.3, 0.5, 0], 14: [-0.2, 0.3, 0], 15: [0.3, 0.7, 0], 16: [-0.2, 0.5, 0] },
  );
  ok(!vtBodyCheck(fake, face, [hand], A).body, "shoulders on the hand are no body");
  // the same guess with the hand itself missed: still no body (above the chin, too narrow)
  ok(!vtBodyCheck(fake, face, [], A).body, "shoulders above the chin are no body");
  // a real body: shoulders under the face, two and a half faces wide, the arms hanging
  const real = pose(
    { 11: [0.63, 0.72], 12: [0.37, 0.72], 13: [0.66, 0.88], 14: [0.34, 0.88], 15: [0.62, 0.98], 16: [0.38, 0.98] },
    { 11: [0.18, 0.45, 0], 12: [-0.18, 0.45, 0], 13: [0.22, 0.18, 0], 14: [-0.22, 0.18, 0], 15: [0.2, -0.05, 0.05], 16: [-0.2, -0.05, 0.05] },
  );
  const rc = vtBodyCheck(real, face, [], A);
  ok(rc.body && rc.arm.L && rc.arm.R, `a real body and its arms (${JSON.stringify(rc)})`);
  const run = (p: ReturnType<typeof pose>, hands: (typeof hand)[]) => {
    const s = new VtSolver({ mirror: false, smooth: 0.2 });
    let st = s.tick(1 / 30, 0);
    for (let i = 1; i <= 30; i++) {
      s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands, pose: p }, i / 30);
      st = s.tick(1 / 30, i / 30);
    }
    return { st, seen: s.bodySeen.body };
  };
  const a = run(fake, [hand]);
  ok(!a.seen, "the solver does not believe the fake body");
  below(Math.abs(a.st.body.roll) + Math.abs(a.st.body.yaw), 0.02, "the avatar's body stays still");
  const b = run(real, []);
  ok(b.seen, "the solver believes the real one");
  above(b.st.armW.L + b.st.armW.R, 1.2, "its arms are driven");
});

test("VTuber: a fist does not drop the arm (the hand vouches for the wrist MediaPipe loses); one doubtful frame loses nothing", () => {
  const face = vtFacePts();
  const A = 16 / 9;
  // the left forearm raised: shoulder, elbow below it, wrist up by the chest
  const img: Record<number, [number, number]> = { 11: [0.63, 0.72], 12: [0.37, 0.72], 13: [0.76, 0.85], 14: [0.34, 0.88], 15: [0.74, 0.66], 16: [0.38, 0.98] };
  const wld: Record<number, [number, number, number]> = { 11: [0.18, 0.45, 0], 12: [-0.18, 0.45, 0], 13: [0.32, 0.25, 0], 14: [-0.22, 0.18, 0], 15: [0.3, 0.5, 0.05], 16: [-0.2, -0.05, 0.05] };
  const pose = (wristVis: number, elbowVis = 0.9) => {
    const vis = (i: number) => (i === 15 ? wristVis : i === 13 ? elbowVis : img[i] ? 0.9 : 0.1);
    return {
      image: Array.from({ length: 33 }, (_, i) => ({ x: img[i]?.[0] ?? 0.5, y: img[i]?.[1] ?? 0.5, z: 0, visibility: vis(i) })),
      world: Array.from({ length: 33 }, (_, i) => ({ x: wld[i]?.[0] ?? 0, y: wld[i]?.[1] ?? 0, z: wld[i]?.[2] ?? 0, visibility: vis(i) })),
    };
  };
  // the hand's picture: its wrist on the body's wrist, the fingers going up
  const hand = (bend: number) => ({
    label: "Left" as const,
    score: 0.9,
    world: vtHand(bend),
    image: Array.from({ length: 21 }, (_, i) => ({ x: 0.74 + (i ? ((i * 7) % 9) / 100 : 0), y: 0.66 - (i ? ((i * 5) % 13) / 100 : 0), z: 0 })),
  });
  ok(vtHandAtWrist({ x: 0.75, y: 0.67, z: 0 }, [hand(0.9)], A), "a hand at the wrist is found");
  ok(!vtHandAtWrist({ x: 0.4, y: 0.67, z: 0 }, [hand(0.9)], A), "one far off is not");
  ok(!vtHandAtWrist({ x: 0.74, y: 0.66, z: 0 }, [], A), "and no hand, none");
  ok(vtBodyCheck(pose(0.15), face, [hand(0.9)], A).arm.L, "a fist's doubtful wrist passes with the hand on it");
  ok(!vtBodyCheck(pose(0.15), face, [], A).arm.L, "without the hand it does not");
  const s = new VtSolver({ mirror: false, smooth: 0.2 });
  let i = 0;
  const step = (p: ReturnType<typeof pose>, hands: ReturnType<typeof hand>[]) => {
    i++;
    s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands, pose: p }, i / 30);
    return s.tick(1 / 30, i / 30);
  };
  let st = step(pose(0.9), [hand(0.1)]);
  for (let k = 0; k < 45; k++) st = step(pose(0.9), [hand(0.1)]);
  above(st.armW.L, 0.95, "the open hand's arm is driven");
  const lower0 = st.arms.L.lower.clone(),
    upper0 = st.arms.L.upper.clone();
  // the fist: MediaPipe's wrist drops to 0.15 for a second, the hand is still tracked on it
  let worstW = 1,
    worstA = 0;
  for (let k = 0; k < 30; k++) {
    st = step(pose(0.15), [hand(1.1)]);
    worstW = Math.min(worstW, st.armW.L);
    worstA = Math.max(worstA, st.arms.L.lower.angleTo(lower0), st.arms.L.upper.angleTo(upper0));
  }
  above(worstW, 0.95, "the arm stays the body's while the fist closes");
  below(worstA, 0.05, "and does not move");
  // back open, then one frame with a doubtful elbow
  for (let k = 0; k < 10; k++) st = step(pose(0.9), [hand(0.1)]);
  worstW = 1;
  worstA = 0;
  for (let k = 0; k < 10; k++) {
    st = step(pose(0.9, k === 2 ? 0.2 : 0.9), [hand(0.1)]);
    worstW = Math.min(worstW, st.armW.L);
    worstA = Math.max(worstA, st.arms.L.lower.angleTo(lower0));
  }
  above(worstW, 0.95, "one bad frame keeps the arm");
  below(worstA, 0.05, "and it does not jump");
  // the wrist really gone and no hand: the arm does let go, smoothly
  let prev = st.armW.L,
    jump = 0;
  for (let k = 0; k < 60; k++) {
    st = step(pose(0.1), []);
    jump = Math.max(jump, Math.abs(st.armW.L - prev));
    prev = st.armW.L;
  }
  below(st.armW.L, 0.3, "an arm with no wrist and no hand fades");
  below(jump, 0.15, "without a jump");
});

test("VTuber: an arm whose elbow is at the frame's edge reaches from the shoulder to the hand, wherever the face sits in the picture", () => {
  const A = 16 / 9;
  // the bare reach: a hand far out → a straight arm toward it; a hand up by the face → the elbow down, the forearm up
  const straight = vtArmTo([1, 0.8], [1.9, 0.8], 0.46, "L");
  above(straight.upper.x, 0.99, "a far hand: the arm straight out");
  const bent = vtArmTo([1.12, 0.85], [1.316, 0.72], 0.46, "L");
  below(bent.upper.y, -0.2, "a hand by the face: the upper arm hangs");
  above(bent.lower.y, 0.5, "and the forearm goes up");
  above(bent.lower.z, 0, "toward the camera");
  const bentR = vtArmTo([0.66, 0.85], [0.464, 0.72], 0.46, "R");
  below(bentR.upper.x, 0, "the right elbow bends out to the right");
  // the camera looking up from the desk: the face low in the picture, the shoulders near its bottom, the raised hand's
  // elbow on the bottom edge (MediaPipe unsure of it), the hand under the picture's middle
  const face = vtFacePts({ cy: 0.6 });
  const sh = vtShoulders(null, face, A)!;
  ok(!!sh && Math.abs(sh.L[1] - 0.83) < 0.03 && sh.L[0] > sh.R[0], `shoulders guessed under the face (${JSON.stringify(sh)})`);
  const img: Record<number, [number, number, number]> = { 11: [0.63, 0.85, 0.9], 12: [0.37, 0.85, 0.9], 13: [0.8, 1.0, 0.3], 14: [0.34, 1.0, 0.2], 15: [0.74, 0.72, 0.3], 16: [0.38, 1.0, 0.1] };
  const pose = (wrist: [number, number] = [0.74, 0.72]) => {
    const im: Record<number, [number, number, number]> = { ...img, 15: [wrist[0], wrist[1], 0.3] as [number, number, number] };
    return {
      image: Array.from({ length: 33 }, (_, i) => ({ x: im[i]?.[0] ?? 0.5, y: im[i]?.[1] ?? 0.5, z: 0, visibility: im[i]?.[2] ?? 0.1 })),
      world: Array.from({ length: 33 }, (_, i) => ({ x: ((im[i]?.[0] ?? 0.5) - 0.5) * 1.2, y: ((im[i]?.[1] ?? 0.5) - 0.85) * 1.2, z: 0, visibility: im[i]?.[2] ?? 0.1 })),
    };
  };
  const hand = (x: number, y: number) => ({
    label: "Left" as const,
    score: 0.9,
    world: vtHand(0.2),
    image: Array.from({ length: 21 }, (_, i) => ({ x: x + (i ? ((i * 7) % 9) / 100 : 0), y: y - (i ? ((i * 5) % 13) / 100 : 0), z: 0 })),
  });
  const run = (p: ReturnType<typeof pose> | null, hands: ReturnType<typeof hand>[]) => {
    const s = new VtSolver({ mirror: false, smooth: 0.2 });
    let st = s.tick(1 / 30, 0);
    for (let i = 1; i <= 45; i++) {
      s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands, pose: p }, i / 30);
      st = s.tick(1 / 30, i / 30);
    }
    return st;
  };
  const a = run(pose(), [hand(0.74, 0.72)]);
  above(a.armW.L, 0.9, "the arm is driven");
  above(a.arms.L.lower.y, 0.5, `the forearm is up, as the camera shows (${a.arms.L.lower.toArray().map((v) => v.toFixed(2))})`);
  below(a.arms.L.upper.y, 0, "the elbow below the shoulder");
  // no body at all: the shoulders from the face
  const b = run(null, [hand(0.74, 0.72)]);
  above(b.arms.L.lower.y, 0.5, "with no body, from the face: the forearm still up");
  // the body's wrist guessed on the shoulder while the hand is up by the face: the hand wins
  const wrongWrist = pose([0.66, 0.86]);
  for (const i of [13, 15]) wrongWrist.image[i].visibility = wrongWrist.world[i].visibility = 0.9;
  wrongWrist.image[13] = { x: 0.7, y: 0.95, z: 0, visibility: 0.9 };
  wrongWrist.world[13] = { x: 0.24, y: 0.12, z: 0, visibility: 0.9 };
  const c = run(wrongWrist, [hand(0.74, 0.6)]);
  above(c.arms.L.lower.y, 0.5, `a body's wrist on the shoulder, the hand by the face: the forearm follows the hand (${c.arms.L.lower.toArray().map((v) => v.toFixed(2))})`);
  // no body, and MediaPipe calls the hand by the face's right side "Right" (its label the wrong way round): the hand
  // is the arm's on that side, not the other arm reaching across the chest
  for (const label of ["Left", "Right"] as const) {
    const s = new VtSolver({ mirror: false, smooth: 0.2 });
    let st = s.tick(1 / 30, 0);
    const hd = { ...hand(0.74, 0.6), label };
    for (let i = 1; i <= 45; i++) {
      s.update({ t: i / 30, face: { blend: {}, matrix: null, points: face, aspect: A }, hands: [hd], pose: null }, i / 30);
      st = s.tick(1 / 30, i / 30);
    }
    ok(st.armW.L > 0.9 && st.armW.R < 0.1, `labelled ${label}: the hand on the left shoulder's side is the left arm's (${st.armW.L.toFixed(2)}, ${st.armW.R.toFixed(2)})`);
    above(st.arms.L.lower.y, 0.5, `labelled ${label}: its forearm up`);
  }
  // the body's model setting: "lite" unless "full" was chosen
  ok(vtNormalize({}).bodyModel === "lite" && vtNormalize({ bodyModel: "full" }).bodyModel === "full" && vtNormalize({ bodyModel: "x" as "full" }).bodyModel === "lite", "the body model setting");
});

test("VTuber: Blender's empty shape keys are dropped from each piece, the ones with data kept under their names", () => {
  const mesh = (moved: boolean[]) => {
    const g = new THREE3.BufferGeometry();
    g.setAttribute("position", new THREE3.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    g.morphAttributes.position = moved.map((m) => new THREE3.Float32BufferAttribute([0, 0, 0, m ? 0.01 : 0, 0, 0, 0, 0, 0], 3));
    g.morphAttributes.normal = moved.map(() => new THREE3.Float32BufferAttribute(new Array(9).fill(0), 3));
    const me = new THREE3.Mesh(g, new THREE3.MeshBasicMaterial());
    me.updateMorphTargets();
    me.morphTargetDictionary = { blink: 0, smile: 1, a: 2 };
    return me;
  };
  const face = mesh([true, false, true]),
    body = mesh([false, false, false]),
    full = mesh([true, true, true]);
  const root = new THREE3.Group();
  root.add(face, body, full);
  vtWithoutEmptyMorphs(root);
  ok(JSON.stringify(face.morphTargetDictionary) === JSON.stringify({ blink: 0, a: 1 }), `the face keeps blink and a (${JSON.stringify(face.morphTargetDictionary)})`);
  ok(face.geometry.morphAttributes.position.length === 2, `two targets left (${face.geometry.morphAttributes.position.length})`);
  ok(face.geometry.morphAttributes.normal.length === 2, `with their normals (${face.geometry.morphAttributes.normal.length})`);
  ok(face.morphTargetInfluences?.length === 2, `and two weights (${face.morphTargetInfluences?.length})`);
  ok(Math.abs((face.geometry.morphAttributes.position[1].array as Float32Array)[3] - 0.01) < 1e-6, "the second is a's data");
  ok(!body.geometry.morphAttributes.position && !body.morphTargetDictionary && !body.morphTargetInfluences, "a piece no key moves has none");
  ok(Object.keys(full.morphTargetDictionary ?? {}).length === 3, `a piece every key moves is left alone (${Object.keys(full.morphTargetDictionary ?? {}).length})`);
});

test("VTuber: one hand found twice is one; a lean fades when it is held", () => {
  const at = (x: number, y: number, label: "Left" | "Right", score: number) => ({
    label,
    score,
    world: vtHand(0.3),
    image: Array.from({ length: 21 }, (_, i) => ({ x: x + ((i * 7) % 11) / 100, y: y + ((i * 5) % 13) / 100, z: 0 })),
  });
  const twice = vtOneEach([at(0.6, 0.3, "Left", 0.7), at(0.61, 0.31, "Right", 0.9)]);
  ok(twice.length === 1 && twice[0].score === 0.9, `one hand found twice → the surer one (${twice.length})`);
  ok(vtOneEach([at(0.2, 0.5, "Right", 0.8), at(0.7, 0.5, "Left", 0.8)]).length === 2, "two hands apart stay two");
  // the head 20 cm to the side of where it started, and staying there
  const m = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, -60, 1];
  const s = new VtSolver({ mirror: false, smooth: 0.2 });
  const face = (x: number) => ({ blend: {}, matrix: m(x), points: vtFacePts(), aspect: 16 / 9 });
  s.update({ t: 0, face: face(0), hands: [], pose: null }, 0);
  let st = s.tick(1 / 30, 0);
  let peak = 0;
  let roll = 0;
  for (let i = 1; i <= 30 * 150; i++) {
    s.update({ t: i / 30, face: face(20), hands: [], pose: null }, i / 30);
    st = s.tick(1 / 30, i / 30);
    if (i < 30) peak = Math.max(peak, Math.abs(st.lean.x));
    if (i === 30 * 10) roll = st.body.roll;
  }
  above(peak, 0.15, "the lean shows at once");
  below(roll, -0.2, `the body tilts with it (10 s on still ${roll.toFixed(2)} rad)`);
  below(Math.abs(st.lean.x), 0.01, "and has faded 150 s later (the new seat is the rest)");
});

test("VTuber: the face's close-up follows it and maps its points back", () => {
  const vw = 1280,
    vh = 720;
  const pts = vtFacePts({ cx: 0.3, cy: 0.45, s: 0.8 });
  const box = vtFaceBox(pts)!;
  ok(!!box, "a box");
  const c = vtNextCrop(null, box, vw, vh)!;
  ok(!!c, "a cut");
  const face = Math.max(box.w * vw, box.h * vh);
  ok(Math.abs(c.size - Math.round(face * 1.9)) <= 1, `cut size ${c.size} for a face ${face}`);
  ok(Math.abs(c.sx + c.size / 2 - (box.x + box.w / 2) * vw) <= 1 && Math.abs(c.sy + c.size / 2 - (box.y + box.h / 2) * vh) <= 1, "centred");
  // the points seen in the cut come back to where they are in the picture
  const inCut = pts.map((p) => ({ x: (p.x * vw - c.sx) / c.size, y: (p.y * vh - c.sy) / c.size, z: (p.z * vw) / c.size }));
  const back = vtUncrop(inCut, c, vw, vh);
  below(Math.max(...back.map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y))), 1e-9, "round trip");
  // a little movement: the cut stays (MediaPipe's tracking keeps fitting); a lot: it follows, the face still inside
  const still = vtNextCrop(c, vtFaceBox(vtFacePts({ cx: 0.3 + 4 / vw, cy: 0.45, s: 0.8 }))!, vw, vh)!;
  ok(still.sx === c.sx && still.sy === c.sy && still.size === c.size, "a still cut");
  const fb = vtFaceBox(vtFacePts({ cx: 0.5, cy: 0.45, s: 0.8 }))!;
  const moved = vtNextCrop(c, fb, vw, vh)!;
  ok(moved.sx > c.sx, "follows");
  ok(moved.sx <= fb.x * vw && moved.sx + moved.size >= (fb.x + fb.w) * vw, "the face inside the cut");
  // a face filling the picture: no cut
  ok(vtNextCrop(null, { x: 0.2, y: 0.02, w: 0.6, h: 0.96 }, vw, vh) === null, "no cut for a big face");
  // the place: a bigger face is nearer, one to the right is at +x
  const p1 = vtHeadPos(vtFacePts({ s: 1 }), vw, vh)!,
    p2 = vtHeadPos(vtFacePts({ s: 2 }), vw, vh)!,
    p3 = vtHeadPos(vtFacePts({ cx: 0.7 }), vw, vh)!;
  ok(Math.abs(p2[2] / p1[2] - 0.5) < 0.02, `nearer ${p1[2]} ${p2[2]}`);
  ok(p1[2] < -20 && p1[2] > -200, `distance ${p1[2]} cm`);
  above(p3[0], 3, "to the right");
  ok(Math.abs(p1[0]) < 0.5, "middle");
});

test("VTuber: irises, lids and lips from the points", () => {
  const A = 16 / 9;
  const look = vtEyeOf(vtFacePts({ gx: 0.12 }), VT_EYE_L, A)!;
  ok(Math.abs(look.gx - 0.12) < 1e-6 && Math.abs(look.gy) < 1e-6, `iris ${JSON.stringify(look)}`);
  ok(Math.abs(look.open - 0.3) < 1e-6, "lids");
  // flipped left to right: the iris reads the other way
  const flip = vtFacePts({ gx: 0.12 }).map((p) => ({ ...p, x: 1 - p.x }));
  ok(Math.abs(vtEyeOf(flip, VT_EYE_R, A)!.gx + 0.12) < 1e-6, "mirrored");
  const lips = vtLipsOf(vtFacePts({ gap: 0.4, width: 0.9 }), A)!;
  ok(Math.abs(lips.gap - 0.4) < 1e-6 && Math.abs(lips.width - 0.9) < 1e-6, `lips ${JSON.stringify(lips)}`);
  // the same face further away reads the same
  const far = vtLipsOf(vtFacePts({ gap: 0.4, width: 0.9, s: 0.4 }), A)!;
  ok(Math.abs(far.gap - 0.4) < 1e-6, "far");
  // MediaPipe's hand labels are a selfie's
  const hs = vtHandsOf({ landmarks: [[{ x: 0, y: 0, z: 0 }]], worldLandmarks: [[{ x: 0, y: 0, z: 0 }]], handedness: [[{ categoryName: "Left", score: 0.9 }]] });
  ok(hs.length === 1 && hs[0].label === "Right" && hs[0].score === 0.9, "label swapped");
});

test("VTuber: the solver takes the gaze and the mouth from the points", () => {
  const s = new VtSolver({ mirror: false, smooth: 0.2, linkEyes: false });
  const m = new THREE3.Matrix4();
  m.setPosition(0, 0, -50);
  const fr = (i: number, o: Parameters<typeof vtFacePts>[0]): VtTrackFrame => ({
    t: i / 30,
    face: { blend: {}, matrix: m.elements.slice(), points: vtFacePts(o), aspect: 16 / 9 },
    hands: [],
    pose: null,
  });
  let i = 0;
  for (; i < 30; i++) s.update(fr(i, {}), i / 30);
  below(Math.abs(s.target.lookX), 0.05, "looking ahead");
  for (; i < 50; i++) s.update(fr(i, { gx: 0.1 }), i / 30);
  above(s.target.lookX, 0.35, "the irises turn the gaze");
  for (; i < 70; i++) s.update(fr(i, { gx: -0.1 }), i / 30);
  below(s.target.lookX, -0.35, "and back the other way");
  // no jawOpen at all: the lips' gap alone opens the mouth
  for (; i < 90; i++) s.update(fr(i, { gap: 0.4 }), i / 30);
  above(s.target.mouth.open, 0.4, "lips open the mouth");
  for (; i < 110; i++) s.update(fr(i, {}), i / 30);
  below(s.target.mouth.open, 0.1, "and shut it");
  // the lids alone, nearly shut: a blink shows
  for (; i < 125; i++) s.update(fr(i, { open: 0.04 }), i / 30);
  above(s.target.blinkL, 0.25, "lids blink");
  // no points (an older result): as before, from the blendshapes
  s.update({ t: 200 / 30, face: { blend: { jawOpen: 0.8 }, matrix: m.elements.slice(), points: [] }, hands: [], pose: null }, 200 / 30);
  ok(Number.isFinite(s.target.mouth.open) && Number.isFinite(s.target.lookX), "no points");
});

test("VTuber: guided calibration sets each person's ranges", () => {
  ok(vtQuantile([3, 1, 2], 0.5) === 2 && Number.isNaN(vtQuantile([], 0.5)), "quantile");
  const many = (v: number, n = 30) => Array.from({ length: n }, (_, i) => v + ((i % 5) - 2) * 0.005);
  const c = vtCalibFrom({
    neutral: { blinkL: many(0.1), blinkR: many(0.12), openL: many(0.28), openR: many(0.3), jaw: many(0.02), lip: many(0.01), smile: many(0.05), browUp: many(0.1), gx: many(0.01), gy: many(0.03), mw: many(0.8) },
    eyesShut: { blinkL: many(0.45), blinkR: many(0.5), openL: many(0.06), openR: many(0.07) },
    mouthOpen: { jaw: many(0.55), lip: many(0.38) },
    // a smile that did not happen: left to learn by itself
    smile: { smile: many(0.07) },
    browsUp: { browUp: many(0.5) },
  });
  ok(!!c.ranges.blinkL && Math.abs(c.ranges.blinkL[0] - 0.1) < 0.01 && c.ranges.blinkL[1] > 0.44, `blink ${JSON.stringify(c.ranges.blinkL)}`);
  ok(!!c.ranges.openL && c.ranges.openL[0] < 0.07 && c.ranges.openL[1] > 0.27, `lids ${JSON.stringify(c.ranges.openL)}`);
  ok(!!c.ranges.jaw && !!c.ranges.lip && !!c.ranges.browUp, "mouth and brows");
  ok(!c.ranges.smile, "no smile seen, no range");
  ok(!!c.gaze0 && Math.abs(c.gaze0[0] - 0.01) < 0.01 && Math.abs((c.mouthW0 ?? 0) - 0.8) < 0.01, "rests");
  // applied: a dim blink (0.45, where the default range wants more) closes the eye fully at once
  const s = new VtSolver({ mirror: false, smooth: 0.2, linkEyes: false });
  s.applyCalibration(c);
  const m = new THREE3.Matrix4();
  m.setPosition(0, 0, -50);
  for (let i = 0; i < 6; i++) s.update({ t: i / 30, face: { blend: { eyeBlinkLeft: 0.47 }, matrix: m.elements.slice(), points: [] }, hands: [], pose: null }, i / 30);
  above(s.target.blinkL, 0.9, "a calibrated blink");
  // a half blink (0.35): the calibrated range takes it further than the default one does
  const half = (x: VtSolver) => {
    for (let i = 10; i < 16; i++) x.update({ t: i / 30, face: { blend: { eyeBlinkLeft: 0.35 }, matrix: m.elements.slice(), points: [] }, hands: [], pose: null }, i / 30);
    return x.target.blinkL;
  };
  const u = new VtSolver({ mirror: false, smooth: 0.2, linkEyes: false });
  const cal = half(s),
    unc = half(u);
  above(cal - unc, 0.15, `calibrated ${cal} vs not ${unc}`);
});

test("VTuber: backlight is evened out, a lit picture left alone", () => {
  const w = 96,
    hh = 54;
  const px = new Uint8ClampedArray(w * hh * 4);
  // a bright window on the left, a dark face on the right
  for (let y = 0; y < hh; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = x < w / 2 ? 235 : 30;
      px[i] = px[i + 1] = px[i + 2] = v;
      px[i + 3] = 255;
    }
  ok(vtBacklitOf(vtTileMeans(px, w, hh, 12)), "backlit");
  const mean = (x0: number, x1: number) => {
    let s = 0,
      n = 0;
    for (let y = 0; y < hh; y++)
      for (let x = x0; x < x1; x++) {
        s += px[(y * w + x) * 4];
        n++;
      }
    return s / n;
  };
  vtLocalContrast(px, w, hh, 1);
  above(mean(w - 20, w), 50, "the dark side lifted");
  below(mean(0, 20), 225, "the window dimmed");
  const flat = new Uint8ClampedArray(w * hh * 4).fill(128);
  ok(!vtBacklitOf(vtTileMeans(flat, w, hh, 12)), "a flat picture is not backlit");
});

// ------------------------------------------------------------ Downloader and Player (src/grab, src/music)

test("Grab: file names, extensions and free names", () => {
  ok(grabExtOf("https://x.org/a/b/Report.final.PDF?x=1#p") === "pdf", "extension from an address");
  ok(grabExtOf("https://x.org/folder/") === "" && grabExtOf("C:\\m\\.hidden") === "", "no extension");
  ok(grabKindOfExt("flac") === "audio" && grabKindOfExt("gif") === "gif" && grabKindOfExt("pdf") === "doc" && grabKindOfExt("xyz") === "file", "kinds");
  ok(grabNameFromUrl("https://x.org/d/%D0%9A%D0%BE%D1%82.pdf?dl=1") === "Кот.pdf", "decoded file name");
  ok(grabSanitize('a<b>:c"d/e\\f|g?h*.txt') === "a_b__c_d_e_f_g_h_.txt", "reserved characters");
  ok(grabSanitize("CON.txt") === "_CON.txt" && grabSanitize("name. ") === "name" && grabSanitize("   ") === "file", "reserved names, trailing dots, empty");
  const long = grabSanitize(`${"x".repeat(300)}.mp3`, 50);
  ok(long.length === 50 && long.endsWith(".mp3"), `long names keep the extension: ${long.length}`);
  const taken = new Set<string>();
  ok(grabUnique("a.pdf", taken) === "a.pdf" && grabUnique("A.PDF", taken) === "A (2).pdf" && grabUnique("a.pdf", taken) === "a (3).pdf", "free names, case-insensitive");
  ok(grabFileNameOf({ id: "1", source: "web", title: "My doc", url: "https://x.org/get?id=5", kind: "doc", ext: "pdf" }) === "My doc.pdf", "title plus extension when the address has no name");
  ok(grabFmtBytes(1536) === "1.5 KB" && grabFmtBytes(0) === "" && grabFmtBytes(5 * 1024 ** 3) === "5.0 GB", "sizes");
  ok(grabUnescape("a &amp; b &#39;c&#x27; &lt;d&gt;") === "a & b 'c' <d>", "HTML entities");
});

test("Grab: booru search keeps the rating filter", () => {
  const safe = grabBooruTags({ site: "gelbooru", tags: "cat_ears  rating:explicit -rating:general", rating: "safe" });
  ok(safe.join(" ") === "cat_ears rating:general", `the user's rating tags are dropped in safe mode: ${safe.join(" ")}`);
  const sens = grabBooruTags({ site: "gelbooru", tags: "fox", rating: "sensitive", gif: true });
  ok(sens.join(" ") === "fox animated_gif -rating:questionable -rating:explicit", sens.join(" "));
  ok(grabBooruTags({ site: "gelbooru", tags: "fox rating:explicit", rating: "all" }).join(" ") === "fox rating:explicit", "all: as typed");
  ok(grabBooruTags({ site: "safebooru", tags: "fox", rating: "safe" }).join(" ") === "fox rating:safe", "safebooru's safe rating");
  const u = new URL(grabBooruUrl({ site: "gelbooru", tags: "fox", page: 2, limit: 42, rating: "safe", apiKey: "K", userId: "7" }));
  ok(u.host === "gelbooru.com" && u.searchParams.get("page") === "dapi" && u.searchParams.get("json") === "1", "the API address");
  ok(u.searchParams.get("pid") === "2" && u.searchParams.get("limit") === "42" && u.searchParams.get("tags") === "fox rating:general", "page, limit and tags");
  ok(u.searchParams.get("api_key") === "K" && u.searchParams.get("user_id") === "7", "the API key when given");
  ok(!new URL(grabBooruUrl({ site: "gelbooru", tags: "x", page: 0, limit: 1, rating: "safe", apiKey: "K" })).searchParams.has("api_key"), "a key without a user id is not sent");
  ok(grabRatingAllowed("general", "safe") && !grabRatingAllowed("sensitive", "safe") && grabRatingAllowed("sensitive", "sensitive") && !grabRatingAllowed("explicit", "sensitive") && grabRatingAllowed("explicit", "all"), "ratings");
});

test("Grab: booru answers become hits, over-rated posts dropped", () => {
  const gel = {
    "@attributes": { limit: 3, offset: 0, count: 3 },
    post: [
      { id: 11, file_url: "https://img3.gelbooru.com/images/aa/bb/f00.png", preview_url: "https://img3.gelbooru.com/thumbnails/aa/bb/thumbnail_f00.jpg", width: 800, height: 600, rating: "general", tags: "fox  cat_ears smile" },
      { id: 12, file_url: "https://img3.gelbooru.com/images/aa/bb/f01.gif", rating: "explicit", tags: "x" },
      { id: 13, file_url: "https://img3.gelbooru.com/images/aa/bb/f02.gif", rating: "general", tags: "y" },
    ],
  };
  const hits = grabParseBooru(gel, "gelbooru", "safe");
  ok(hits.length === 2, `the explicit post is dropped: ${hits.length}`);
  ok(hits[0].kind === "image" && hits[0].ext === "png" && hits[0].width === 800 && hits[0].title === "fox cat_ears smile", "fields");
  ok(hits[0].name === "gelbooru_11.png" && hits[0].referer === "https://gelbooru.com/" && hits[0].page!.includes("id=11"), "name, referer, page");
  ok(grabParseBooru(gel, "gelbooru", "safe", true).map((x) => x.id).join() === "gelbooru:13", "GIFs only");
  ok(grabParseBooru({ "@attributes": { count: 0 } }, "gelbooru", "safe").length === 0, "no posts");
  const safe = [{ id: 5, directory: "12", image: "abc.jpg", rating: "safe", tags: "tree" }];
  const sb = grabParseBooru(safe, "safebooru", "safe");
  ok(sb.length === 1 && sb[0].url === "https://safebooru.org/images/12/abc.jpg" && sb[0].thumb === "https://safebooru.org/thumbnails/12/thumbnail_abc.jpg", "safebooru addresses from its folder and name");
  ok(grabParseTagSuggest([{ value: "cat_ears", post_count: "1200" }, { label: "" }])[0].count === 1200, "tag suggestions");
});

test("Grab: Commons, Internet Archive and Giphy", () => {
  const cu = new URL(grabCommonsUrl("moon landing", "pdf", 40));
  ok(cu.searchParams.get("gsrsearch") === "moon landing filemime:application/pdf" && cu.searchParams.get("gsroffset") === "40" && cu.searchParams.get("origin") === "*", "Commons search");
  ok(grabCommonsFilter("flac") === "filemime:audio/x-flac" && grabCommonsFilter("ogg") === "filemime:application/ogg" && grabCommonsFilter("doc") === "filetype:office", "Commons filters");
  const cj = {
    continue: { gsroffset: 40 },
    query: {
      pages: {
        "9": { pageid: 9, index: 2, title: "File:B.pdf", imageinfo: [{ url: "https://upload.wikimedia.org/b/B.pdf", size: 2048, descriptionurl: "https://commons.wikimedia.org/wiki/File:B.pdf" }] },
        "8": { pageid: 8, index: 1, title: "File:A map.png", imageinfo: [{ url: "https://upload.wikimedia.org/a/A_map.png", thumburl: "https://upload.wikimedia.org/thumb/a.png", width: 10, height: 5 }] },
      },
    },
  };
  const c = grabParseCommons(cj);
  ok(c.hits.map((x) => x.title).join("|") === "A map|B" && c.next === 40 && c.hits[1].size === 2048, "Commons results in order, next page");
  ok(grabParseCommons({ query: { pages: {} } }).next === null, "last page");
  const au = new URL(grabArchiveSearchUrl("jazz", "mp3", 2));
  ok(au.searchParams.get("q") === "(jazz) AND mediatype:(audio)" && au.searchParams.getAll("fl[]").includes("identifier") && au.searchParams.get("page") === "2", "Archive search");
  ok(grabArchiveMediatype("pdf") === "texts" && grabArchiveMediatype("mp4") === "movies", "Archive media types");
  const s = grabParseArchiveSearch({ response: { numFound: 1, docs: [{ identifier: "jazz-78", title: "Jazz 78s", creator: ["A", "B"] }] } });
  ok(s.total === 1 && s.items[0].creator === "A, B", "Archive items");
  const files = grabParseArchiveFiles({ files: [{ name: "disc 1/01 Song.mp3", size: "4000" }, { name: "cover.jpg" }, { name: "02.MP3" }] }, s.items[0], ["mp3"]);
  ok(files.length === 2 && files[0].url === "https://archive.org/download/jazz-78/disc%201/01%20Song.mp3" && files[0].size === 4000 && files[0].name === "01 Song.mp3", "Archive files, path segments encoded");
  const gu = new URL(grabGiphyUrl("KEY", "cat", "safe", 40));
  ok(gu.searchParams.get("rating") === "g" && gu.searchParams.get("offset") === "40", "Giphy search");
  const g = grabParseGiphy({ data: [{ id: "q1", title: "Cat", url: "https://giphy.com/gifs/q1", images: { original: { url: "https://media.giphy.com/q1/giphy.gif?cid=1", size: "999" }, fixed_width_small: { url: "https://media.giphy.com/q1/s.gif" } } }] });
  ok(g[0].url === "https://media.giphy.com/q1/giphy.gif" && g[0].size === 999 && g[0].name === "giphy_q1.gif", "Giphy results");
});

test("Grab: web search by file type, DuckDuckGo's page and a page's links", () => {
  ok(grabWebQuery(" moon ", "pdf", "nasa.gov") === "moon filetype:pdf site:nasa.gov", "the query");
  ok(grabExtsOf("jpg").join() === "jpg,jpeg" && grabExtsOf(".cbz").join() === "cbz", "file type extensions");
  const du = new URL(grabDdgUrl("moon filetype:pdf", 30));
  ok(du.host === "html.duckduckgo.com" && du.searchParams.get("q") === "moon filetype:pdf" && du.searchParams.get("s") === "30", "DuckDuckGo address");
  ok(grabGoogleUrl("a b").endsWith("q=a+b"), "Google address");
  const html = `
    <div class="result results_links result--ad"><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x&amp;u3=1">Ad</a></div>
    <div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnasa.gov%2Fdocs%2Fmoon.pdf&amp;rut=abc">The <b>Moon</b> &amp; us</a></div>
    <div class="result"><a rel="nofollow" class="result__a" href="https://example.org/page.html">A page</a></div>
    <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnasa.gov%2Fdocs%2Fmoon.pdf&amp;rut=x">dup</a></div>`;
  const all = grabParseDdg(html);
  ok(all.length === 2 && all[0].url === "https://nasa.gov/docs/moon.pdf" && all[0].title === "The Moon & us" && all[0].author === "nasa.gov", `results unwrapped, the ad and the duplicate left out: ${all.length}`);
  ok(grabParseDdg(html, ["pdf"]).length === 1, "only files of the type");
  ok(grabDdgBlocked('<div class="anomaly-modal">') && !grabDdgBlocked(html), "robot check");
  const page = `<html><head><base href="/files/"></head><body>
    <a href="a.pdf">Paper A</a> <a href='../b.PDF#page=2'>B</a> <a href="https://cdn.x.org/c.mp3?k=1">c</a>
    <a href="javascript:void(0)">x.pdf</a> <a href="mailto:a@b.pdf">m</a> <img src="pics/cat.gif" alt="a cat"> <a href="index.html">home</a>
    <a href="a.pdf">again</a></body></html>`;
  const links = grabPageLinks(page, "https://site.org/docs/list.html");
  ok(links.map((l) => l.url).join(" ") === "https://site.org/files/a.pdf https://site.org/b.PDF https://cdn.x.org/c.mp3?k=1 https://site.org/files/pics/cat.gif", `links resolved against <base>, scripts and pages left out: ${links.map((l) => l.url).join(" ")}`);
  ok(links[0].title === "Paper A" && links[3].title === "a cat" && links[3].kind === "gif" && links[3].thumb === links[3].url && links[0].referer === "https://site.org/docs/list.html", "titles, kinds, referer");
  ok(grabPageLinks(page, "https://site.org/", ["mp3"]).length === 1, "only the asked types");
});

test("Grab: YouTube addresses, yt-dlp's list and command line", () => {
  ok(grabYoutubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10") === "dQw4w9WgXcQ" && grabYoutubeId("https://youtu.be/dQw4w9WgXcQ") === "dQw4w9WgXcQ" && grabYoutubeId("https://youtube.com/shorts/dQw4w9WgXcQ?x") === "dQw4w9WgXcQ", "video ids");
  ok(grabYoutubeId("https://vimeo.com/123") === "" && grabIsYoutube("https://music.youtube.com/watch?v=x") && !grabIsYoutube("not a url"), "other sites");
  ok(grabIsPlaylist("https://www.youtube.com/playlist?list=PL123") && grabIsPlaylist("https://www.youtube.com/@channel") && !grabIsPlaylist("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1"), "playlists (a video inside one is a video)");
  ok(grabYtSearch("lofi", 900) === "ytsearch500:lofi", "search target (as far as the pages go)");
  {
    const a = grabYtPage("lofi", 16, 30, "soundcloud");
    ok(a.join(" ") === "-J --flat-playlist --no-warnings --encoding utf-8 --playlist-items 16-30 -- scsearch30:lofi", `the next page of a search: ${a.join(" ")}`);
  }
  const list = grabParseYtJson({
    _type: "playlist",
    title: "Mix",
    entries: [
      { _type: "url", ie_key: "Youtube", id: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Song", duration: 212, channel: "Rick" },
      { _type: "url", ie_key: "YoutubeTab", id: "PL9", url: "https://www.youtube.com/playlist?list=PL9", title: "A list", playlist_count: 12 },
      null,
    ],
  });
  ok(list.playlist && list.title === "Mix" && list.hits.length === 2, "entries");
  ok(list.hits[0].thumb === "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg" && list.hits[0].duration === 212 && list.hits[0].author === "Rick" && list.hits[0].viaYtdlp === true, "a video entry");
  ok(list.hits[1].entries === 12, "a playlist entry");
  const one = grabParseYtJson({ id: "abc", title: "Clip", webpage_url: "https://vimeo.com/1", thumbnails: [{ url: "s.jpg", width: 100 }, { url: "b.jpg", width: 1920 }] });
  ok(!one.playlist && one.hits[0].url === "https://vimeo.com/1" && one.hits[0].thumb === "s.jpg", "one video from another site");
  const a = grabYtdlpArgs({ url: "https://youtu.be/dQw4w9WgXcQ", dir: "D:\\Music", mode: "audio", audioFormat: "opus" });
  ok(a.includes("-x") && a[a.indexOf("--audio-format") + 1] === "opus" && a[a.indexOf("-P") + 1] === "D:\\Music" && a.includes("--no-playlist"), "audio");
  ok(a[a.length - 2] === "--" && a[a.length - 1] === "https://youtu.be/dQw4w9WgXcQ", "the address after --, never read as an option");
  ok(!a.some((x) => x.startsWith("--exec")), "no --exec");
  const v = grabYtdlpArgs({ url: "https://www.youtube.com/playlist?list=PL1", dir: "D:\\V", mode: "video", height: 720, playlist: true });
  ok(v[v.indexOf("-S") + 1] === "res:720,acodec:m4a" && v.includes("--yes-playlist") && v[v.indexOf("-o") + 1].startsWith("%(playlist_title|Playlist)s/") && v.includes("mp4"), "video of a playlist");
  ok(grabYtInfoArgs("ytsearch5:x").join(" ") === "-J --flat-playlist --no-warnings --encoding utf-8 -- ytsearch5:x", "info arguments");
});

test("Grab: progress lines of yt-dlp and curl", () => {
  const p = grabParseYtProgress("NVPROG 1048576 4194304 NA 524288.5 6 3 12")!;
  ok(p.received === 1048576 && p.total === 4194304 && p.speed === 524288.5 && p.eta === 6 && p.item === 3 && p.items === 12, "yt-dlp progress");
  const e = grabParseYtProgress("[download] NVPROG 10 NA 2000 NA NA NA NA")!;
  ok(e.total === 2000 && e.speed === 0 && e.item === undefined, "estimated total, unknowns");
  ok(grabParseYtProgress("[download] 10% of 5MiB") === null, "other lines");
  ok(grabParseYtFile("NVFILE D:\\Music\\Song.mp3") === "D:\\Music\\Song.mp3" && grabParseYtFile("hello") === null, "finished file");
  ok(grabYtError(["[youtube] x: Downloading", "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable", "done"]) === "Video unavailable", "the error");
  const c = grabParseCurlMeter("  45 30.1M   45 13.6M    0     0  2048k      0  0:00:15  0:00:06  0:00:09 2100k")!;
  ok(c.total === Math.round(30.1 * 1024 * 1024) && c.received === Math.round(13.6 * 1024 * 1024) && c.eta === 9 && c.speed === 2100 * 1024, "curl meter");
  ok(grabParseCurlMeter("  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current") === null, "the heading");
  ok(grabFmtDur(3725) === "1:02:05" && grabFmtDur(65) === "1:05" && grabFmtDur(undefined) === "", "durations");
  const l = grabLinkHit("https://x.org/a/pic.GIF");
  ok(!l.viaYtdlp && l.kind === "gif" && l.thumb === "https://x.org/a/pic.GIF", "a file link");
  ok(grabLinkHit("https://www.youtube.com/watch?v=dQw4w9WgXcQ").viaYtdlp && grabLinkHit("https://vimeo.com/1").viaYtdlp, "a video page goes to yt-dlp");
});

test("Grab: the download queue", () => {
  const q = new GrabQueue(2);
  const spec = (n: number) => ({ title: `t${n}`, kind: "file" as const, how: "http" as const, url: `https://x.org/${n}`, dir: "D:\\d", name: `${n}` });
  const a = q.add(spec(1))!,
    b = q.add(spec(2))!,
    c = q.add(spec(3))!;
  ok(q.add(spec(1)) === null, "the same address to the same folder is not added twice");
  ok(q.add({ ...spec(1), dir: "D:\\other" }) !== null, "another folder is fine");
  const started = q.next();
  ok(started.length === 2 && started[0] === a && started[1] === b && a.state === "running", "two at a time, oldest first");
  ok(q.next().length === 0, "none while both run");
  q.progress(a.id, { received: 50, total: 100, speed: 10, eta: 5 });
  q.progress(c.id, { received: 50, total: 100, speed: 10, eta: 5 });
  ok(a.received === 50 && c.received === 0, "progress only for a running job");
  q.file(a.id, "D:\\d\\1");
  q.finish(a.id);
  const look = (j: { state: string; received: number }) => ({ state: j.state, received: j.received });
  ok(look(a).state === "done" && look(a).received === 100 && a.files[0] === "D:\\d\\1", "finished");
  ok(q.cancel(b.id) === true && look(b).state === "cancelled" && q.cancel(b.id) === false, "cancel a running job");
  const s = q.stats();
  ok(s.done === 1 && s.cancelled === 1 && s.queued === 2, `counts: ${JSON.stringify(s)}`);
  q.retry(b.id);
  ok(look(b).state === "queued" && look(b).received === 0, "retry");
  const d = q.jobs.find((j) => j.dir === "D:\\other")!;
  const waitingIds = () => q.jobs.filter((j) => j.state === "queued").map((j) => j.id).join();
  ok(waitingIds() === [b.id, c.id, d.id].join(), `waiting in order: ${waitingIds()}`);
  q.move(d.id, -1);
  ok(waitingIds() === [b.id, d.id, c.id].join(), "moved earlier");
  q.move(b.id, -1);
  ok(waitingIds() === [b.id, d.id, c.id].join(), "the first cannot move earlier");
  const run = q.next();
  ok(run.length === 2, "two start again");
  q.fail(run[0].id, "404");
  ok(run[0].state === "error" && run[0].error === "404", "failed");
  q.remove(run[1].id);
  ok(q.get(run[1].id) !== undefined, "a running job is not removed");
  q.clearFinished();
  ok(q.jobs.every((j) => j.state === "queued" || j.state === "running"), "finished ones cleared");
  ok(grabJobShare({ state: "running", received: 50, total: 100, item: 3, items: 4 }) === (2 + 0.5) / 4 && grabJobShare({ state: "done", received: 0, total: 0 }) === 1, "playlist share");
});

test("Player: tracks from file names, search and sort", () => {
  const t1 = mpTrackFrom("D:\\Music\\Daft Punk - One More Time.mp3", 10, 3);
  ok(t1.artist === "Daft Punk" && t1.title === "One More Time" && t1.folder === "D:\\Music" && t1.name === "Daft Punk - One More Time.mp3", "artist and title");
  const t2 = mpTrackFrom("D:/M/Album/03 - Intro.flac");
  ok(t2.title === "Intro" && t2.artist === "" && t2.folder === "D:/M/Album", "a track number dropped");
  const t3 = mpTrackFrom("D:\\M\\Lofi beats [dQw4w9WgXcQ].opus");
  ok(t3.title === "Lofi beats", "a YouTube id dropped");
  ok(mpTrackFrom("D:\\M\\07. Artist – Song.m4a").artist === "Artist", "en dash and '07.'");
  ok(mpIsAudio("x.FLAC") && mpIsAudio("x.opus") && !mpIsAudio("x.jpg"), "audio files");
  const list = [t1, t2, t3, { ...mpTrackFrom("D:\\M\\b.mp3"), modified: 9 }];
  ok(mpFilter(list, "daft TIME").length === 1 && mpFilter(list, "").length === 4 && mpFilter(list, "zzz").length === 0, "search by every word");
  ok(mpSort(list, "title").map((t) => t.title).join() === "b,Intro,Lofi beats,One More Time", "by title");
  ok(mpSort(list, "added")[0].modified === 9, "newest first");
  ok(mpSort(list, "artist")[0].artist === "Daft Punk", "with an artist first");
});

test("Player: play queue with shuffle and repeat", () => {
  const items = ["a", "b", "c", "d", "e"];
  const q = new MpQueue(mpRng(7));
  q.set(items, 1);
  ok(q.current() === "b", "starts where asked");
  ok(q.next() === "c" && q.next() === "d" && q.next() === "e", "next in order");
  ok(q.next(true) === null, "stops at the end");
  ok(q.next() === "e", "a click on next at the end stays");
  q.repeat = "all";
  ok(q.next(true) === "a", "repeat all wraps");
  ok(q.prev() === "e", "previous wraps too");
  q.repeat = "one";
  ok(q.next(true) === "e" && q.next() === "a", "repeat one repeats when the track ends, a click moves on");
  q.repeat = "off";
  q.set(items, 2);
  q.setShuffle(true);
  ok(q.current() === "c" && q.order[0] === 2 && [...q.order].sort().join() === "0,1,2,3,4", "shuffle keeps the current track first");
  const seen = [q.current()];
  for (let i = 0; i < 4; i++) seen.push(q.next());
  ok(new Set(seen).size === 5, `every track once: ${seen.join()}`);
  q.repeat = "all";
  const last = q.current();
  const first = q.next(true);
  ok(first !== last && q.order[q.order.length - 1] === items.indexOf(last!), "a new round does not repeat the last track");
  q.setShuffle(false);
  ok(q.order.join() === "0,1,2,3,4" && q.current() === first, "shuffle off restores the list order");
  q.set(items, 0);
  q.playNext("x");
  q.enqueue("y");
  ok(q.upcoming().join() === "x,b,c,d,e,y", `play next and add to queue: ${q.upcoming().join()}`);
  q.next();
  q.remove("b");
  ok(q.current() === "x" && q.upcoming().join() === "c,d,e,y", "remove keeps the current");
  q.remove("x");
  ok(q.current() === "c", "removing the current moves on");
  ok(q.jump("e") && q.current() === "e" && !q.jump("zz"), "jump");
  const r1 = mpRng(1),
    r2 = mpRng(1);
  ok(r1() === r2() && r1() !== r1(), "seeded random");
});

test("Player: M3U playlists and times", () => {
  const paths = mpParseM3u("#EXTM3U\r\n#EXTINF:120,A - B\r\nsub\\a.mp3\r\n\r\nD:\\x\\b.flac\r\nhttps://r.org/s.mp3\r\n../c.mp3\n", "C:\\Lists\\");
  ok(paths.join("|") === "C:\\Lists\\sub\\a.mp3|D:\\x\\b.flac|https://r.org/s.mp3|C:\\Lists\\..\\c.mp3", paths.join("|"));
  const m = mpToM3u([{ path: "D:\\a.mp3", title: "Song", artist: "Me", duration: 61.6 }, { path: "D:\\b.mp3", title: "B", artist: "" }]);
  ok(m === "#EXTM3U\r\n#EXTINF:62,Me - Song\r\nD:\\a.mp3\r\n#EXTINF:-1,B\r\nD:\\b.mp3\r\n", JSON.stringify(m));
  ok(mpFmtTime(0) === "0:00" && mpFmtTime(187.9) === "3:07" && mpFmtTime(3600) === "1:00:00" && mpFmtTime(NaN) === "0:00", "times");
});

test("Grab: Danbooru search, tags and posts", () => {
  const q = { site: "danbooru" as const, tags: "cat_ears rating:e", page: 0, limit: 20, rating: "safe" as const };
  const u = new URL(grabBooruUrl(q));
  ok(u.origin + u.pathname === "https://danbooru.donmai.us/posts.json", `address: ${u}`);
  ok(u.searchParams.get("tags") === "cat_ears rating:g" && u.searchParams.get("page") === "1" && u.searchParams.get("limit") === "20", `params: ${u.search}`);
  ok(!u.searchParams.has("login"), "no account, no login");
  const k = new URL(grabBooruUrl({ ...q, page: 2, apiKey: "KEY", userId: "neko" }));
  ok(k.searchParams.get("login") === "neko" && k.searchParams.get("api_key") === "KEY" && k.searchParams.get("page") === "3", "account and page");
  ok(grabBooruTags({ ...q, rating: "sensitive" }).join(" ") === "cat_ears rating:g,s", "sensitive is one list tag");
  ok(grabBooruTags({ ...q, rating: "all", gif: true }).join(" ") === "cat_ears rating:e animated_gif", "all keeps the user's rating tag");
  const g = new URL(grabBooruUrl({ ...q, site: "gelbooru" }));
  ok(g.hostname === "gelbooru.com" && g.searchParams.get("pid") === "0", "Gelbooru stays as it was");
  ok(grabBooruSuggest("cat", "danbooru").startsWith("https://danbooru.donmai.us/autocomplete.json?") && new URL(grabBooruSuggest("cat", "danbooru")).searchParams.get("search[query]") === "cat", "Danbooru's own suggestions");
  ok(grabBooruSuggest("cat").includes("gelbooru.com") && grabBooruSuggest("cat").includes("autocomplete2"), "Gelbooru's suggestions by default");
  const posts = [
    { id: 1, rating: "g", file_url: "https://cdn.donmai.us/original/a.png", file_ext: "png", large_file_url: "https://cdn.donmai.us/sample/a.jpg", preview_file_url: "https://cdn.donmai.us/preview/a.jpg", tag_string_character: "hatsune_miku", tag_string_general: "1girl", tag_string_artist: "someone other", image_width: 100, image_height: 200, file_size: 1234 },
    { id: 2, rating: "e", file_url: "https://cdn.donmai.us/original/b.png", file_ext: "png" },
    { id: 3, rating: "s" },
    { id: 4, rating: "q", file_url: "https://cdn.donmai.us/original/c.gif", file_ext: "gif" },
    { id: 5, rating: "s", file_url: "https://cdn.donmai.us/original/d.webm", file_ext: "webm" },
  ];
  const all = grabParseBooru(posts, "danbooru", "all");
  ok(all.map((h) => h.id).join() === "danbooru:1,danbooru:2,danbooru:4,danbooru:5", `a post without an address is left out: ${all.map((h) => h.id)}`);
  const a = all[0];
  ok(a.page === "https://danbooru.donmai.us/posts/1" && a.preview === "https://cdn.donmai.us/sample/a.jpg" && a.thumb === "https://cdn.donmai.us/preview/a.jpg", "page, preview and thumbnail");
  ok(a.title === "hatsune_miku" && a.author === "someone" && a.name === "danbooru_1.png" && a.width === 100 && a.size === 1234 && a.rating === "general", `fields: ${JSON.stringify(a)}`);
  ok(grabParseBooru(posts, "danbooru", "safe").map((h) => h.id).join() === "danbooru:1", "safe: general only");
  ok(grabParseBooru(posts, "danbooru", "sensitive").map((h) => h.id).join() === "danbooru:1,danbooru:5", "Danbooru's s is sensitive, not safe");
  ok(grabParseBooru(posts, "danbooru", "all", true).map((h) => h.id).join() === "danbooru:4", "GIFs only");
  ok(grabParseBooru({ success: false }, "danbooru", "all").length === 0, "an error answer gives nothing");
  ok(grabDanLimit("HTTP 422: You cannot search for more than 2 tags at a time") && !grabDanLimit("HTTP 500"), "the tag limit is recognised");
});

test("Grab: SoundCloud through yt-dlp", () => {
  ok(grabYtSearch("lofi beats", 12, "soundcloud") === "scsearch12:lofi beats" && grabYtSearch(" cats ") === "ytsearch20:cats", "search targets");
  const r = grabParseYtJson({
    _type: "playlist",
    entries: [
      { ie_key: "Soundcloud", id: "123", url: "https://soundcloud.com/a/b", title: "B", uploader: "a", duration: 61, thumbnails: [{ url: "https://i1.sndcdn.com/t100.jpg", width: 100 }, { url: "https://i1.sndcdn.com/t500.jpg", width: 500 }] },
      { ie_key: "Youtube", id: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "V" },
    ],
  });
  const [sc, yt] = r.hits;
  ok(sc.source === "soundcloud" && sc.kind === "audio" && sc.id === "sc:123" && sc.viaYtdlp, `SoundCloud hit: ${JSON.stringify(sc)}`);
  ok(sc.thumb === "https://i1.sndcdn.com/t100.jpg" && sc.duration === 61 && sc.author === "a", "the small thumbnail, length and author");
  ok(yt.source === "youtube" && yt.kind === "video" && grabHitOrigin(yt) === "youtube" && grabHitOrigin(sc) === "soundcloud", "YouTube beside it");
});

test("Grab: all sources, full view and hover", () => {
  const h = (url: string, more: Partial<ReturnType<typeof grabLinkHit>> = {}) => ({ ...grabLinkHit(url), ...more });
  const a = [h("https://a.org/1.png"), h("https://a.org/2.png"), h("https://a.org/3.png")];
  const b = [h("https://b.org/1.png")];
  const c = [h("https://c.org/1.png"), h("https://a.org/1.png")];
  const m = grabMergeHits([a, b, [], c]);
  ok(m.map((x) => x.url).join() === ["https://a.org/1.png", "https://b.org/1.png", "https://c.org/1.png", "https://a.org/2.png", "https://a.org/3.png"].join(), `taken in turn, once each: ${m.map((x) => x.url)}`);
  ok(grabMergeHits([]).length === 0, "nothing");
  ok(grabHitOrigin({ ...a[0], source: "booru", id: "danbooru:5" }) === "danbooru" && grabHitOrigin({ ...a[0], source: "commons" }) === "commons", "origins");
  const img = h("https://a.org/big.png", { preview: "https://a.org/sample.jpg" });
  ok(grabViewOf(img).type === "image" && grabViewOf(img).src === "https://a.org/sample.jpg", "a picture shows its sample");
  const gif = h("https://a.org/x.gif", { preview: "https://a.org/x.jpg" });
  ok(grabViewOf(gif).src === "https://a.org/x.gif", "a GIF plays itself");
  ok(grabViewOf(h("https://a.org/v.mp4")).type === "video" && grabViewOf(h("https://a.org/v.mkv", { thumb: "t.jpg" })).type === "thumb", "a video file plays when the WebView can");
  const yt = h("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  ok(grabViewOf(yt).type === "embed" && grabViewOf(yt).src.startsWith("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?"), "a YouTube result plays in YouTube's player");
  const other = h("https://vimeo.com/12345", { thumb: "t.jpg" });
  ok(grabViewOf(other).type === "thumb" && grabViewOf(other).src === "t.jpg", "other yt-dlp results show their thumbnail");
  ok(grabHoverSrc(gif) === gif.url && grabHoverSrc({ ...gif, size: 20 * 1024 * 1024 }) === "", "a GIF plays on hover unless it is large");
  ok(grabHoverSrc(h("https://a.org/v.webm")) === "https://a.org/v.webm" && grabHoverSrc(img) === "" && grabHoverSrc(yt) === "", "videos play, pictures and yt-dlp results do not");
  ok(grabRemember(["a", "b", "c"], "a", 3).join() === "b,c,a" && grabRemember(["a", "b", "c"], "d", 3).join() === "b,c,d", "downloaded addresses: newest last, capped");
});

test("Grab: pausing and resuming downloads", () => {
  const q = new GrabQueue(1);
  const spec = (n: number) => ({ title: `t${n}`, kind: "file" as const, how: "http" as const, url: `https://x.org/${n}`, dir: "D:\\d", name: `${n}` });
  const a = q.add(spec(1))!,
    b = q.add(spec(2))!,
    c = q.add(spec(3))!;
  ok(q.next()[0] === a, "the first starts");
  q.progress(a.id, { received: 30, total: 100, speed: 10, eta: 7 });
  ok(q.pause(a.id) === true && a.state === "paused" && a.speed === 0 && a.received === 30, "a running download pauses (and must be stopped)");
  ok(q.pause(a.id) === false, "pausing twice does nothing");
  ok(q.pause(c.id) === false && c.state === "paused", "a waiting one pauses with nothing to stop");
  ok(q.stats().paused === 2, `counted: ${JSON.stringify(q.stats())}`);
  const run = q.next();
  ok(run.length === 1 && run[0] === b, "a paused download does not start");
  q.resume(a.id);
  ok((a.state as string) === "queued" && a.resume === true, "resumed: queued, to go on from where it stopped");
  q.resume(c.id);
  ok((c.state as string) === "queued" && !c.resume, "nothing received: starts over");
  q.finish(b.id);
  ok(q.next()[0] === a, "the resumed one runs next");
});

// tiny byte builders for the tag tests
const mpCat = (...parts: (Uint8Array | number[])[]) => {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const mpUtf8 = (s: string) => new TextEncoder().encode(s);
const mpLat = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 255);
const mpBe = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const mpLe = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const mpSafe = (n: number) => [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127];
const mpUtf16 = (s: string) => {
  const out = [0xff, 0xfe];
  for (const ch of s) out.push(ch.charCodeAt(0) & 255, ch.charCodeAt(0) >> 8);
  return out;
};
const mpJpeg = mpCat([0xff, 0xd8, 0xff, 0xe0], new Uint8Array(28).fill(7));
const mpPng = mpCat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], new Uint8Array(24).fill(9));
const mpId3 = (frames: Uint8Array[], ver = 3) => {
  const body = mpCat(...frames, new Uint8Array(12));
  return mpCat(mpLat("ID3"), [ver, 0, 0], mpSafe(body.length), body);
};
const mpFrame = (id: string, data: Uint8Array, ver = 3) => mpCat(mpLat(id), ver === 4 ? mpSafe(data.length) : mpBe(data.length), [0, 0], data);
const mpVorbis = (items: string[]) => mpCat(mpLe(6), mpLat("neko 1"), mpLe(items.length), ...items.map((x) => mpCat(mpLe(mpUtf8(x).length), mpUtf8(x))));
const mpFlacPic = (type: number, mime: string, data: Uint8Array) => mpCat(mpBe(type), mpBe(mime.length), mpLat(mime), mpBe(0), new Uint8Array(16), mpBe(data.length), data);
const mpB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const mpReader = (file: Uint8Array) => async (o: number, n: number) => file.slice(o, o + n);

test("Player: ID3 tags, covers and lyrics", async () => {
  const tag = mpId3([
    mpFrame("TIT2", mpCat([3], mpUtf8("Кошка"))),
    mpFrame("TPE1", mpCat([0], mpLat("Artist"))),
    mpFrame("TALB", mpCat([1], mpUtf16("Альбом"))),
    mpFrame("TYER", mpCat([0], mpLat("1999"))),
    mpFrame("TRCK", mpCat([0], mpLat("3/12"))),
    mpFrame("USLT", mpCat([3], mpLat("eng"), mpUtf8("desc"), [0], mpUtf8("line one\nline two"))),
    mpFrame("APIC", mpCat([0], mpLat("image/png"), [0, 0], mpLat("back"), [0], mpPng)),
    mpFrame("APIC", mpCat([0], mpLat("image/jpeg"), [0, 3], [0], mpJpeg)),
    mpFrame("APIC", mpCat([0], mpLat("image/png"), [0, 4], [0], mpPng)),
  ]);
  ok(mpId3Size(tag) === tag.length, "the tag's size from its header");
  const t = mpId3v2(tag);
  ok(t.title === "Кошка" && t.artist === "Artist" && t.album === "Альбом" && t.year === 1999 && t.trackNo === 3, `text frames: ${JSON.stringify({ ...t, cover: undefined })}`);
  ok(t.lyrics === "line one\nline two", `lyrics: ${t.lyrics}`);
  ok(t.cover?.mime === "image/jpeg" && t.cover.data.length === mpJpeg.length, "the front cover wins over the others");
  const v4 = mpId3([mpFrame("TIT2", mpCat([3], mpUtf8("Four")), 4), mpFrame("TDRC", mpCat([3], mpUtf8("2004-05-06")), 4)], 4);
  const t4 = mpId3v2(v4);
  ok(t4.title === "Four" && t4.year === 2004, "ID3v2.4 with a TDRC date");
  ok(Object.keys(mpId3v2(mpLat("not a tag at all"))).length === 0, "not a tag");
  // ID3v1, written in Windows-1251 as old Russian files were
  const v1 = new Uint8Array(128);
  v1.set(mpLat("TAG"), 0);
  v1.set([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2], 3);
  v1.set(mpLat("Old Band"), 33);
  v1.set(mpLat("Old Album"), 63);
  v1.set(mpLat("1987"), 93);
  v1[126] = 7;
  const o1 = mpId3v1(v1);
  ok(o1.title === "Привет" && o1.artist === "Old Band" && o1.year === 1987 && o1.trackNo === 7, `ID3v1: ${JSON.stringify(o1)}`);
  ok(mpDecodeLatin(mpLat("Café")) === "Café", "Latin-1 stays Latin-1");
  // an MP3 whose ID3v2 has no title: the ID3v1 at its end gives it
  const file = mpCat(mpId3([mpFrame("TPE1", mpCat([0], mpLat("V2 Artist")))]), new Uint8Array(500), v1);
  const r = await mpReadTags(mpReader(file), file.length, "MP3");
  ok(r.title === "Привет" && r.artist === "V2 Artist" && r.album === "Old Album", `both tags: ${JSON.stringify(r)}`);
});

test("Player: FLAC, Ogg and MP4 tags", async () => {
  const comment = mpVorbis(["TITLE=Flac Song", "ARTIST=One", "artist=Two", "ALBUM=Lossless", "DATE=2011-02-03", "TRACKNUMBER=04/10", "LYRICS=la la"]);
  const flac = mpCat(
    mpLat("fLaC"),
    [0, 0, 0, 34], new Uint8Array(34),
    [4, ...mpBe(comment.length).slice(1)], comment,
    [6, ...mpBe(mpFlacPic(3, "image/png", mpPng).length).slice(1)], mpFlacPic(3, "image/png", mpPng),
    [0x86, ...mpBe(mpFlacPic(0, "image/jpeg", mpJpeg).length).slice(1)], mpFlacPic(0, "image/jpeg", mpJpeg),
    new Uint8Array(100),
  );
  const f = await mpReadTags(mpReader(flac), flac.length, "flac");
  ok(f.title === "Flac Song" && f.artist === "One, Two" && f.album === "Lossless" && f.year === 2011 && f.trackNo === 4 && f.lyrics === "la la", `FLAC: ${JSON.stringify({ ...f, cover: undefined })}`);
  ok(f.cover?.mime === "image/png", "FLAC: the front cover, not the later other picture");
  // Ogg Vorbis: identification and comment packets on one page, the comment longer than a segment
  const long = "x".repeat(600);
  const pic = mpFlacPic(3, "image/jpeg", mpJpeg);
  const cpk = mpCat([3], mpLat("vorbis"), mpVorbis(["TITLE=Ogg Song", "ARTIST=Opus Fan", "LYRICS=" + long, "METADATA_BLOCK_PICTURE=" + mpB64(pic)]), [1]);
  const idpk = mpCat([1], mpLat("vorbis"), new Uint8Array(23));
  const lace = (n: number) => {
    const out: number[] = [];
    for (; n >= 255; n -= 255) out.push(255);
    out.push(n);
    return out;
  };
  const segs = [...lace(idpk.length), ...lace(cpk.length)];
  const ogg = mpCat(mpLat("OggS"), [0, 2], new Uint8Array(8), mpLe(77), mpLe(0), new Uint8Array(4), [segs.length], segs, idpk, cpk);
  const o = mpOggTags(ogg);
  ok(o?.title === "Ogg Song" && o.artist === "Opus Fan" && o.lyrics === long && o.cover?.mime === "image/jpeg", `Ogg: ${JSON.stringify({ ...o, cover: !!o?.cover, lyrics: o?.lyrics?.length })}`);
  ok(mpOggTags(ogg.subarray(0, ogg.length - 20)) === null, "a cut comment packet asks for more");
  const opusTags = mpCat(mpLat("OpusTags"), mpVorbis(["TITLE=Opus Song"]));
  const opus = mpCat(mpLat("OggS"), [0, 2], new Uint8Array(8), mpLe(5), mpLe(0), new Uint8Array(4), [2, 19, opusTags.length], mpLat("OpusHead"), new Uint8Array(11), opusTags);
  ok((await mpReadTags(mpReader(opus), opus.length, "opus")).title === "Opus Song", "Opus tags");
  // MP4: ftyp, the sound, then moov/udta/meta/ilst
  const atom = (type: string, ...body: (Uint8Array | number[])[]) => {
    const b = mpCat(...body);
    return mpCat(mpBe(8 + b.length), mpLat(type), b);
  };
  const data = (kind: number, v: Uint8Array | number[]) => atom("data", mpBe(kind), [0, 0, 0, 0], v);
  const moov = atom(
    "moov",
    atom("mvhd", new Uint8Array(20)),
    atom(
      "udta",
      atom(
        "meta",
        [0, 0, 0, 0],
        atom("hdlr", new Uint8Array(25)),
        atom(
          "ilst",
          atom("\u00a9nam", data(1, mpUtf8("Mp4 Song"))),
          atom("aART", data(1, mpUtf8("Album Artist"))),
          atom("\u00a9alb", data(1, mpUtf8("Mp4 Album"))),
          atom("\u00a9day", data(1, mpUtf8("2020-01-01T00:00:00Z"))),
          atom("trkn", data(0, [0, 0, 0, 5, 0, 12, 0, 0])),
          atom("\u00a9lyr", data(1, mpUtf8("words"))),
          atom("covr", data(13, mpJpeg)),
        ),
      ),
    ),
  );
  const m = mpMoov(moov);
  ok(m.title === "Mp4 Song" && m.artist === "Album Artist" && m.album === "Mp4 Album" && m.year === 2020 && m.trackNo === 5 && m.lyrics === "words" && m.cover?.mime === "image/jpeg", `MP4: ${JSON.stringify({ ...m, cover: !!m.cover })}`);
  const mp4 = mpCat(atom("ftyp", mpLat("M4A "), new Uint8Array(4)), atom("mdat", new Uint8Array(3000)), moov);
  ok((await mpReadTags(mpReader(mp4), mp4.length, "m4a")).title === "Mp4 Song", "moov found after the sound");
  // a video's moov: megabytes of sample tables before udta (only the headers and udta/meta are read)
  const big = atom("moov", atom("mvhd", new Uint8Array(20)), atom("trak", new Uint8Array(3_000_000)), moov.subarray(8 + 28));
  const vid = mpCat(atom("ftyp", mpLat("isom"), new Uint8Array(4)), big, atom("mdat", new Uint8Array(100)));
  let readBytes = 0;
  const counting = async (o: number, n: number) => {
    const part = vid.slice(o, o + n);
    readBytes += part.length;
    return part;
  };
  const bv = await mpReadTags(counting, vid.length, "mp4");
  ok(bv.title === "Mp4 Song" && bv.cover?.mime === "image/jpeg", `big moov: ${JSON.stringify({ ...bv, cover: !!bv.cover })}`);
  ok(readBytes < 100_000, `big moov: the sample tables are skipped (${readBytes} bytes read)`);
  ok(Object.keys(await mpReadTags(mpReader(mpLat("nothing")), 7, "wav")).length === 0, "other formats: nothing");
});

test("Player: Matroska/WebM tags and attached covers", async () => {
  const idB = (id: number) => {
    const o: number[] = [];
    for (let v = id; v; v = Math.floor(v / 256)) o.unshift(v & 255);
    return o;
  };
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const el = (id: number, ...body: (Uint8Array | number[])[]) => {
    const b = mpCat(...body);
    return mpCat(idB(id), [0x10 | (b.length >>> 24), (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255], b);
  };
  const simple = (name: string, val: string) => el(0x67c8, el(0x45a3, mpUtf8(name)), el(0x4487, mpUtf8(val)));
  const tagsBody = mpCat(el(0x7373, simple("TITLE", "Mkv Song"), simple("ARTIST", "Mkv Artist"), simple("DATE_RELEASED", "2019-05-01"), simple("LYRICS", "mkv words")));
  const t = mpMkvTags(tagsBody);
  ok(t.title === "Mkv Song" && t.artist === "Mkv Artist" && t.year === 2019 && t.lyrics === "mkv words", `tags: ${JSON.stringify(t)}`);
  const att = (name: string, mime: string, data: Uint8Array) => el(0x61a7, el(0x466e, mpUtf8(name)), el(0x4660, mpLat(mime)), el(0x465c, data));
  const attBody = mpCat(att("small_cover.png", "image/png", mpPng), att("notes.txt", "text/plain", new Uint8Array(40)), att("cover_land.jpg", "image/jpeg", mpJpeg));
  ok(mpMkvAtt(attBody)?.mime === "image/jpeg", "the landscape cover before the small one; text files are not pictures");
  ok(mpMkvAtt(att("notes.txt", "text/plain", new Uint8Array(40))) === undefined, "no picture attached: no cover");
  // a whole file: seek head, segment info, a cluster, then the tags and the attachments (found through the seek head)
  const tags = el(0x1254c367, tagsBody);
  const attachments = el(0x1941a469, attBody);
  const info = el(0x1549a966, el(0x7ba9, mpUtf8("Info Title")));
  const cluster = el(0x1f43b675, new Uint8Array(5000));
  const seekHead = (pt: number, pa: number) => el(0x114d9b74, el(0x4dbb, el(0x53ab, idB(0x1254c367)), el(0x53ac, u32(pt))), el(0x4dbb, el(0x53ab, idB(0x1941a469)), el(0x53ac, u32(pa))));
  const sh = seekHead(0, 0).length;
  const posT = sh + info.length + cluster.length;
  const head = el(0x1a45dfa3, el(0x4282, mpLat("matroska")));
  const mkv = mpCat(head, el(0x18538067, seekHead(posT, posT + tags.length), info, cluster, tags, attachments));
  const m = await mpReadTags(mpReader(mkv), mkv.length, "mkv");
  ok(m.title === "Mkv Song" && m.artist === "Mkv Artist" && m.cover?.mime === "image/jpeg", `MKV: ${JSON.stringify({ ...m, cover: m.cover?.mime })}`);
  // a WebM with only a title in its info and a segment of unknown size (as a live recording writes)
  const webm = mpCat(el(0x1a45dfa3, el(0x4282, mpLat("webm"))), idB(0x18538067), [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], info, cluster);
  const w = await mpReadTags(mpReader(webm), webm.length, "webm");
  ok(w.title === "Info Title" && !w.cover, `WebM: ${JSON.stringify(w)}`);
  ok(Object.keys(await mpReadTags(mpReader(mpLat("not a matroska file")), 19, "mkv")).length === 0, "not Matroska: nothing");
});

test("Player: web video details and YouTube's player messages", () => {
  const emb = "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&playsinline=1";
  const u = new URL(ytJsApi(emb, "http://localhost:1420", { mute: 1 }));
  ok(u.searchParams.get("enablejsapi") === "1" && u.searchParams.get("origin") === "http://localhost:1420" && u.searchParams.get("mute") === "1" && u.searchParams.get("autoplay") === "1", `the scripting interface: ${u}`);
  ok(ytJsApi("https://w.soundcloud.com/player/?url=x", "http://a") === "https://w.soundcloud.com/player/?url=x", "other players are left as they are");
  ok(!new URL(ytJsApi(emb, "tauri://localhost")).searchParams.has("origin"), "no origin that is not a web one");
  const m = ytMsg(JSON.stringify({ event: "infoDelivery", info: { currentTime: 12.5, duration: 200, playerState: 1, volume: 50 } }));
  ok(m?.t === 12.5 && m.dur === 200 && m.state === 1, `infoDelivery: ${JSON.stringify(m)}`);
  ok(ytMsg('{"event":"onStateChange","info":0}')?.state === 0, "a state change");
  ok(ytMsg("not json") === null && ytMsg({ event: "other" }) === null && ytMsg('{"event":"infoDelivery","info":{"volume":3}}') === null, "other messages: nothing");
  ok(JSON.parse(ytCommand("seekTo", [30, true])).func === "seekTo", "a command");
  const a = ytDetailArgs("https://www.youtube.com/watch?v=dQw4w9WgXcQ", true, 40);
  ok(a.includes("--skip-download") && a.includes("--write-comments") && a.some((x) => x.includes("max_comments=40,40,0,0")) && a[a.length - 2] === "--", `yt-dlp details: ${a.join(" ")}`);
  ok(!ytDetailArgs("u", false).includes("--write-comments"), "no comments asked: none fetched");
  const d = ytDetails({
    title: "Song",
    channel: "Chan",
    channel_follower_count: 4200000,
    view_count: 1500000000,
    like_count: 18000000,
    comment_count: 2400000,
    upload_date: "20091025",
    description: "Line one\r\nLine two",
    comments: [
      { author: "@a", text: "first", like_count: 10, timestamp: 1700000000, parent: "root" },
      { author: "@b", text: "a reply", parent: "abc" },
      { author: "@c", text: "pinned one", is_pinned: true, author_is_uploader: true, is_favorited: true, author_thumbnail: "https://yt3.ggpht.com/x" },
      { author: "@d", text: "   " },
    ],
  });
  ok(d.title === "Song" && d.channel === "Chan" && d.subs === 4200000 && d.views === 1500000000 && d.likes === 18000000 && d.commentCount === 2400000 && d.date === "2009-10-25" && d.description === "Line one\nLine two", `details: ${JSON.stringify({ ...d, comments: d.comments?.length })}`);
  ok(d.comments?.length === 2 && d.comments[0].text === "pinned one" && d.comments[0].pinned && d.comments[0].byOwner && d.comments[0].hearted && d.comments[0].avatar === "https://yt3.ggpht.com/x" && d.comments[1].likes === 10, `comments: pinned first, no replies or empty ones: ${JSON.stringify(d.comments)}`);
  ok(ytDetails({ title: "x" }).comments === undefined, "comments not asked for: undefined");
  ok(ytFmtCount(1500000000, "en") === "1.5B" && ytFmtCount(1234, "en") === "1.2K" && ytFmtCount(999, "en") === "999", `counts: ${ytFmtCount(1500000000, "en")} ${ytFmtCount(1234, "en")}`);
  ok(ytFmtAgo(1000, "en", 1000 * 1000 + 3 * 86400 * 1000) === "3 days ago", `ago: ${ytFmtAgo(1000, "en", 1000 * 1000 + 3 * 86400 * 1000)}`);
  const parts = ytSplit("Intro 0:00, chorus 1:23 and 1:02:03 (see https://example.com/a.) not 12:345 or 3:75");
  const times = parts.filter((x) => "time" in x).map((x) => (x as { time: number }).time);
  const urls = parts.filter((x) => "url" in x).map((x) => (x as { url: string }).url);
  ok(times.join(",") === "0,83,3723", `times: ${times}`);
  ok(urls.join() === "https://example.com/a", `addresses: ${urls}`);
  ok(parts.map((x) => x.text).join("") === "Intro 0:00, chorus 1:23 and 1:02:03 (see https://example.com/a.) not 12:345 or 3:75", "the text is kept whole");
});

test("Player: lyrics (LRC) and LRCLIB", () => {
  const l = mpParseLrc("\ufeff[ti:Song]\r\n[offset:+500]\r\n[00:01.00][00:10.50]Hello\r\n[00:05.2] World \r\n[00:12]\r\n");
  ok(l.synced && l.lines.length === 4, `synced: ${JSON.stringify(l)}`);
  const ts = l.lines.map((x) => x.t);
  ok(Math.abs(ts[0] - 0.5) < 1e-9 && Math.abs(ts[1] - 4.7) < 1e-9 && Math.abs(ts[2] - 10) < 1e-9 && Math.abs(ts[3] - 11.5) < 1e-9, `times, sorted, with the offset: ${ts}`);
  ok(l.lines[1].text === "World" && l.lines[2].text === "Hello" && l.lines[3].text === "", "texts; an empty timed line is a pause");
  ok(mpLyricAt(l.lines, 0.2) === -1 && mpLyricAt(l.lines, 0.5) === 0 && mpLyricAt(l.lines, 5) === 1 && mpLyricAt(l.lines, 100) === 3 && mpLyricAt([], 3) === -1, "the line being sung");
  const p = mpParseLrc("\n\n  Line a\n\nLine b\n\n");
  ok(!p.synced && p.lines.map((x) => x.text).join("|") === "Line a||Line b" && p.lines[0].t === -1, `plain: ${JSON.stringify(p)}`);
  const ans = [
    { plainLyrics: "plain", duration: 200 },
    { syncedLyrics: "[00:01]far", duration: 230 },
    { syncedLyrics: "[00:01]near", duration: 201 },
    { instrumental: true, syncedLyrics: "[00:01]x", duration: 200 },
  ];
  ok(mpPickLrclib(ans, 200)?.synced === "[00:01]near", "synced and close in length");
  ok(mpPickLrclib([{ plainLyrics: "plain", duration: 200 }, { syncedLyrics: "[00:01]far", duration: 260 }], 200)?.plain === "plain", "too far in length is skipped");
  ok(mpPickLrclib(ans)?.synced === "[00:01]far", "no length known: the first synced one");
  ok(mpPickLrclib({ error: 1 }) === null && mpPickLrclib([{ instrumental: true }], 10) === null, "nothing usable");
  const u = new URL(mpLrclibUrl({ title: "A B", artist: "C" }));
  ok(u.hostname === "lrclib.net" && u.searchParams.get("track_name") === "A B" && u.searchParams.get("artist_name") === "C", `search: ${u}`);
  ok(new URL(mpLrclibUrl({ title: "Only", artist: "" })).searchParams.get("q") === "Only", "no artist: a free search");
});

test("Player: albums, equalizer and waveform", () => {
  const tr = (path: string, album: string, artist: string, trackNo?: number) => ({ ...mpTrackFrom(path), album: album || undefined, artist, trackNo });
  const list = [
    tr("D:\\m\\Ann\\Blue\\b.mp3", "Blue", "Ann", 2),
    tr("D:\\m\\Ann\\Blue\\a.mp3", "Blue", "Ann", 1),
    tr("D:\\m\\Mix\\1.mp3", "Hits", "X"),
    tr("D:\\m\\Mix\\2.mp3", "Hits", "Y"),
    tr("D:\\m\\X\\Hits\\3.mp3", "Hits", "X"),
    tr("D:\\m\\loose\\song.mp3", "", ""),
  ];
  const al = mpGroupAlbums(list);
  ok(al.length === 4, `albums: ${al.map((a) => `${a.title}/${a.artist}/${a.tracks.length}`)}`);
  const blue = al.find((a) => a.title === "Blue")!;
  ok(blue.artist === "Ann" && blue.tracks.map((t) => t.trackNo).join() === "1,2", "an album in track order");
  const mix = al.find((a) => a.title === "Hits" && a.tracks.length === 2)!;
  ok(mix && mix.artist === "", "a compilation in one folder is one album of various artists");
  ok(al.some((a) => a.title === "Hits" && a.artist === "X" && a.tracks.length === 1), "the same album name in another folder stays apart");
  ok(al.some((a) => a.title === "loose" && a.tracks.length === 1), "untagged tracks: their folder");
  ok(al[0].title === "Blue" && al[al.length - 1].artist === "", "by artist, various last");
  ok(Object.values(mpEqPresets).every((g) => g.length === mpEqBands.length), "every preset sets every band");
  ok(mpEqPresetOf([...mpEqPresets.rock]) === "rock" && mpEqPresetOf([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]) === "" && mpEqPresetOf(new Array(10).fill(0)) === "flat", "presets recognised");
  ok(mpEqHeadroom([6, 0, 0]) === -3 && mpEqHeadroom([-3, -3]) === 0 && mpEqHeadroom([4], -2) === -4 && mpEqHeadroom([0], 3) === 0, "headroom");
  const w = mpResample(new Uint8Array([0, 255, 0, 0, 128, 0]), 3);
  ok(w.length === 3 && w[0] === 1 && w[1] === 0 && Math.abs(w[2] - 128 / 255) < 1e-6, `bars: ${Array.from(w)}`);
  const up = mpResample(new Uint8Array([51, 102]), 4);
  ok(Array.from(up).map((x) => Math.round(x * 255)).join() === "51,51,102,102" && mpResample(new Uint8Array(0), 5).every((x) => x === 0) && mpResample(new Uint8Array(3), 0).length === 0, "more bars than peaks; none");
});

test("Player: music videos in the library", () => {
  ok(mpIsVideo("D:\\m\\Clip [dQw4w9WgXcQ].MP4") && mpIsVideo("a.webm") && mpIsVideo("a.mkv") && !mpIsVideo("a.mp3") && !mpIsVideo("a.m4a"), "video files");
  ok(mpIsPlayable("a.mp4") && mpIsPlayable("a.flac") && !mpIsPlayable("a.txt") && !mpIsPlayable("cover.jpg"), "what the library lists");
  ok(mpPlayExt.includes("mp4") && mpPlayExt.includes("mp3"), "the scan asks for both");
  const t = mpTrackFrom("D:\\m\\Artist - Song [dQw4w9WgXcQ].mp4");
  ok(t.artist === "Artist" && t.title === "Song", `a downloaded clip's name: ${t.artist} / ${t.title}`);
  const v = grabYtdlpArgs({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", dir: "D:\\m", mode: "video", height: 1080, compat: true }).join(" ");
  ok(v.includes("-S vcodec:h264,res:1080,acodec:m4a") && v.includes("--merge-output-format mp4"), `H.264 for the player: ${v}`);
  const plain = grabYtdlpArgs({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", dir: "D:\\m", mode: "video", height: 720 }).join(" ");
  ok(plain.includes("-S res:720") && !plain.includes("vcodec"), "the Downloader keeps any codec");
});

test("Settings shared by every build: a build meeting the file keeps the fuller value of each key", () => {
  const local = { "nv.music": '{"playlists":[{"id":"a","name":"Anime","paths":["x.mp3"]}]}', "nv.lang": '"ru"', "nv.only.here": "1" };
  const file = { "nv.music": '{"playlists":[]}', "nv.lang": '"en"', "nv.only.there": "2" };
  const m = settingsMergeFirst(local, file);
  ok(m["nv.music"] === local["nv.music"], "the playlists made in this build stay");
  ok(m["nv.lang"] === '"en"', `the same length: the file's (${m["nv.lang"]})`);
  ok(m["nv.only.here"] === "1" && m["nv.only.there"] === "2", "keys from both");
});

test("Grab: what was downloaded is not downloaded again; playlists keep the site's order", () => {
  ok(grabMediaIdOfPath("D:\\m\\Mix\\003 - Artist - Song [dQw4w9WgXcQ].mp3") === "dQw4w9WgXcQ", "the id in a playlist file's name");
  ok(grabMediaIdOfPath("D:/m/Rain [123456789].opus") === "123456789" && grabMediaIdOfPath("D:\\m\\song.mp3") === "" && grabMediaIdOfPath("D:\\m\\[ab].mp3") === "", "SoundCloud's numbers; none in a plain name");
  ok(grabEntryIdOf({ id: "yt:dQw4w9WgXcQ", source: "youtube", title: "", url: "", kind: "video", viaYtdlp: true }) === "dQw4w9WgXcQ", "a result's id");
  ok(grabEntryIdOf({ id: "yt:list", source: "youtube", title: "", url: "", kind: "video", viaYtdlp: true, entries: 3 }) === "" && grabEntryIdOf({ id: "x1", source: "web", title: "", url: "", kind: "image" }) === "", "none for a whole playlist or a web file");
  ok(grabArchiveText(["dQw4w9WgXcQ", "42"]) === "youtube dQw4w9WgXcQ\nsoundcloud 42\nyoutube 42\n", `the archive yt-dlp reads: ${JSON.stringify(grabArchiveText(["dQw4w9WgXcQ", "42"]))}`);
  const order = grabOrderByEntries(["D:\\m\\B [bbbbb].mp3", "D:\\m\\mine.mp3", "D:\\m\\A [aaaaa].mp3", "D:\\m\\C [ccccc].mp3"], ["aaaaa", "bbbbb", "ccccc"]);
  ok(JSON.stringify(order) === JSON.stringify(["D:\\m\\A [aaaaa].mp3", "D:\\m\\B [bbbbb].mp3", "D:\\m\\C [ccccc].mp3", "D:\\m\\mine.mp3"]), `the site's order, the others after: ${order}`);
  const a = grabYtdlpArgs({ url: "https://www.youtube.com/playlist?list=PL1", dir: "D:\\m", mode: "audio", audioFormat: "mp3", playlist: true, archive: "D:\\m\\.nekor-archive.txt" });
  const i = a.indexOf("--download-archive");
  ok(i >= 0 && a[i + 1] === "D:\\m\\.nekor-archive.txt", `the archive goes to yt-dlp: ${a.join(" ")}`);
  ok(!grabYtdlpArgs({ url: "https://youtu.be/dQw4w9WgXcQ", dir: "D:\\m", mode: "audio" }).includes("--download-archive"), "none without one");
});

test("Grab: Openverse, players and stream addresses", () => {
  const u = new URL(grabOvUrl("images", " cat ", "gif", 2));
  ok(u.origin + u.pathname === "https://api.openverse.org/v1/images/" && u.searchParams.get("q") === "cat" && u.searchParams.get("extension") === "gif" && u.searchParams.get("page") === "2" && u.searchParams.get("page_size") === "20", `Openverse address: ${u}`);
  ok(new URL(grabOvUrl("audio", "rain", "ogg")).searchParams.get("extension") === "ogg,oga,opus" && !new URL(grabOvUrl("audio", "rain")).searchParams.has("extension"), "audio, every extension of a type; none for any");
  ok(grabLicense("by-sa", "4.0") === "CC BY-SA 4.0" && grabLicense("cc0", "1.0") === "CC0" && grabLicense("pdm") === "Public domain" && grabLicense("") === "", "licences as people write them");
  const img = grabParseOv(
    {
      result_count: 2,
      page_count: 7,
      results: [
        { id: "a1", title: "Cat", url: "https://live.staticflickr.com/1/cat.gif", foreign_landing_url: "https://flickr.com/p/1", creator: "Ann", license: "by", license_version: "2.0", filetype: "gif", filesize: 1000, width: 320, height: 240, thumbnail: "https://api.openverse.org/v1/images/a1/thumb/" },
        { id: "a2", title: "Dog", url: "https://upload.wikimedia.org/x/Dog.png", filetype: null, thumbnail: null },
        { id: "bad", url: "javascript:alert(1)" },
      ],
    },
    "images",
  );
  ok(img.pages === 7 && img.hits.length === 2, `two hits of seven pages: ${img.hits.length}`);
  const [cat, dog] = img.hits;
  ok(cat.id === "openverse:a1" && cat.source === "openverse" && cat.kind === "gif" && cat.ext === "gif" && cat.page === "https://flickr.com/p/1" && cat.thumb?.endsWith("/a1/thumb/"), `a GIF: ${JSON.stringify(cat)}`);
  ok(cat.author === "Ann" && cat.license === "CC BY 2.0" && cat.size === 1000 && cat.width === 320 && cat.name === "cat.gif", "author, licence, size, name");
  ok(dog.kind === "image" && dog.ext === "png" && dog.thumb === dog.url, "a picture without a thumbnail shows itself");
  const snd = grabParseOv({ results: [{ id: "s1", title: "Rain", url: "https://cdn.freesound.org/x/123", filetype: "mp3", duration: 61500, license: "cc0" }] }, "audio").hits[0];
  ok(snd.kind === "audio" && snd.duration === 61.5 && snd.name === "Rain.mp3" && snd.license === "CC0", `a sound: ${JSON.stringify(snd)}`);
  ok(grabViewOf(snd).type === "audio" && grabViewOf(snd).src === snd.url, "a sound plays in the full view");
  ok(grabParseOv({}, "images").hits.length === 0 && grabParseOv(null, "audio").pages === 0, "an odd answer");
  ok(grabIsFileExt("pdf") && grabIsFileExt("MP3") && !grabIsFileExt("html") && !grabIsFileExt("php") && !grabIsFileExt(""), "file extensions, not pages");

  const yt = { ...grabLinkHit("https://youtu.be/dQw4w9WgXcQ"), source: "youtube" as const };
  ok(grabEmbedOf(yt) === "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&playsinline=1", `YouTube's player: ${grabEmbedOf(yt)}`);
  const list = grabLinkHit("https://www.youtube.com/playlist?list=PLabc_-1");
  ok(grabEmbedOf(list) === "https://www.youtube-nocookie.com/embed/videoseries?list=PLabc_-1&autoplay=1&rel=0&playsinline=1", `a playlist: ${grabEmbedOf(list)}`);
  ok(grabEmbedOf(grabLinkHit("https://www.youtube.com/playlist?list=PL%22onerror")) === "", "a playlist id that is not one");
  const sc = { ...grabLinkHit("https://api.soundcloud.com/tracks/1"), source: "soundcloud" as const, page: "https://soundcloud.com/a/b" };
  const scu = new URL(grabEmbedOf(sc));
  ok(scu.origin === "https://w.soundcloud.com" && scu.searchParams.get("url") === "https://soundcloud.com/a/b" && scu.searchParams.get("auto_play") === "true", `SoundCloud's player: ${scu}`);
  ok(grabEmbedOf(grabLinkHit("https://vimeo.com/1")) === "" && grabEmbedOf(grabLinkHit("https://evil.com/soundcloud.com/x")) === "", "no player for other sites");

  const a = grabStreamArgs("https://youtu.be/dQw4w9WgXcQ");
  ok(a[0] === "-J" && a.includes("--no-playlist") && a[a.indexOf("-f") + 1].startsWith("best[vcodec!=none][acodec!=none][protocol^=http]") && a[a.length - 2] === "--" && a[a.length - 1] === "https://youtu.be/dQw4w9WgXcQ", `stream arguments: ${a.join(" ")}`);
  ok(grabStreamArgs("https://soundcloud.com/a/b", true).some((x) => x.startsWith("bestaudio")), "sound only");
  ok(grabStreamUrl({ url: "https://r1.googlevideo.com/v?x=1" }) === "https://r1.googlevideo.com/v?x=1" && grabStreamUrl({ requested_downloads: [{ url: "https://a/b" }] }) === "https://a/b", "the address from -J");
  ok(grabStreamUrl({ url: "file:///c:/x" }) === "" && grabStreamUrl(null) === "", "only web addresses");
  const audio = grabYtdlpArgs({ url: "https://youtu.be/dQw4w9WgXcQ", dir: "D:\\M", mode: "audio" });
  ok(audio[audio.indexOf("-o") + 1] === "%(title)s [%(id)s].%(ext)s", "audio files keep the video id in their name (for SponsorBlock)");
});

test("Player: trimming", async () => {
  ok(JSON.stringify(mpNormCuts([[30, 20], [5, 1], [19, 22], [50, 50.1], [-3, 0.5]], 60)) === JSON.stringify([[0, 0.5], [1, 5], [19, 30]]), `sorted, joined, clamped, slips dropped: ${JSON.stringify(mpNormCuts([[30, 20], [5, 1], [19, 22], [50, 50.1], [-3, 0.5]], 60))}`);
  ok(JSON.stringify(mpNormCuts([[55, 59.9]], 60)) === "[[55,60]]", "a cut that nearly reaches the end runs to it");
  const cuts = mpNormCuts([[0, 8], [100, 110], [170, 180]], 180);
  ok(mpStartCuts(cuts, 0) === 8 && mpStartCuts(cuts, 3) === 8 && mpStartCuts(cuts, 50) === 50 && mpStartCuts(cuts, 105) === 110, "the start skips a cut it is in");
  ok(mpEndCuts(cuts, 180) === 170 && mpEndCuts([[10, 20]], 180) === 180 && mpEndCuts([], 0) === 0, "a cut to the end ends the track there");
  ok(mpCrossed(cuts, 99.8, 100.1)?.[1] === 110 && mpCrossed(cuts, 99.8, 99.9) === null, "playback running into a cut");
  ok(mpCrossed(cuts, -1, 100.1) === null && mpCrossed(cuts, 100.05, 100.3) === null, "not after a seek, nor from inside it (the user wanted to hear it)");
  ok(mpCrossed(cuts, 99.8, 110.5) === null, "a cut already passed is not gone back to");
  ok(mpSkipTarget(cuts, 105) === 110 && mpSkipTarget(cuts, 50) === null && mpSkipTarget(cuts, 109.99) === null, "where a time inside a cut goes");
  ok(mpNextCut(cuts, 50) === 100 && mpNextCut(cuts, 175) === Infinity, "the next cut");
  ok(Math.abs(mpKept(cuts, 180) - 152) < 1e-9, `kept: ${mpKept(cuts, 180)}`);
  const sp = mpSplitCuts(cuts, 180);
  ok(sp.a === 8 && sp.b === 170 && JSON.stringify(sp.mid) === "[[100,110]]", `split: ${JSON.stringify(sp)}`);
  ok(JSON.stringify(mpJoinCuts(sp.a, sp.b, sp.mid, 180)) === JSON.stringify(cuts) && mpJoinCuts(0, 180, [], 180).length === 0, "joined back; nothing cut");
  ok(mpFmtCut(83.44) === "1:23.4" && mpFmtCut(5) === "0:05.0" && mpFmtCut(3725.5) === "1:02:05.5", `times: ${mpFmtCut(83.44)}`);
  ok(mpParseCut("1:23.5") === 83.5 && mpParseCut("83") === 83 && mpParseCut("1:02:03") === 3723 && mpParseCut("0:07,5") === 7.5, "typed times");
  ok(Number.isNaN(mpParseCut("abc")) && Number.isNaN(mpParseCut("1:-2")) && Number.isNaN(mpParseCut("")), "not times");

  // ten seconds of peaks: 3 s quiet, 4 s of sound, 3 s quiet
  const peaks = new Uint8Array(1000);
  peaks.fill(200, 300, 700);
  peaks.fill(5, 0, 300);
  const e = mpSilentEdges(peaks);
  ok(e.length === 2 && Math.abs(e[0][1] - 2.85) < 1e-9 && Math.abs(e[1][0] - 7.3) < 1e-9 && e[1][1] === 10, `silence at both ends: ${JSON.stringify(e)}`);
  peaks.fill(200, 0, 150);
  ok(mpSilentEdges(peaks).length === 1, "sound from the very start: nothing cut there");
  ok(mpSilentEdges(new Uint8Array(500)).length === 0 && mpSilentEdges([]).length === 0, "all quiet, or nothing: no cut");

  ok(mpYtIdOfPath("D:\\M\\Song [dQw4w9WgXcQ].mp3") === "dQw4w9WgXcQ" && mpYtIdOfPath("D:/M/a [x].mp3") === "" && mpYtIdOfPath("D:\\[dQw4w9WgXcQ]\\b.mp3") === "", "the YouTube id in a file name");
  ok(mpTrackFrom("D:\\M\\Song [123456789].mp3").title === "Song", "SoundCloud's numeric id is left out of the title");
  const su = new URL(mpSponsorUrl("C0FF"));
  ok(su.pathname === "/api/skipSegments/c0ff" && JSON.parse(su.searchParams.get("categories") ?? "[]").includes("music_offtopic"), `SponsorBlock address: ${su}`);
  const pre = await mpHashPrefix("dQw4w9WgXcQ");
  ok(/^[0-9a-f]{4}$/.test(pre) && pre === (await mpHashPrefix("dQw4w9WgXcQ")), `hash prefix: ${pre}`);
  const sb = mpSponsorCuts(
    [
      { videoID: "other", segments: [{ segment: [1, 2], category: "sponsor", actionType: "skip" }] },
      {
        videoID: "dQw4w9WgXcQ",
        segments: [
          { segment: [0, 12.5], category: "music_offtopic", actionType: "skip", videoDuration: 212 },
          { segment: [200, 212], category: "outro", actionType: "skip", videoDuration: 212 },
          { segment: [50, 60], category: "sponsor", actionType: "mute" },
          { segment: [70, 65], category: "sponsor", actionType: "skip" },
          { segment: [80, 90], category: "filler", actionType: "skip" },
        ],
      },
    ],
    "dQw4w9WgXcQ",
  );
  ok(JSON.stringify(sb.cuts) === "[[0,12.5],[200,212]]" && sb.cats.join() === "music_offtopic,outro" && sb.dur === 212, `SponsorBlock's skips for this video only: ${JSON.stringify(sb)}`);
  ok(mpSponsorCuts({}, "x").cuts.length === 0, "an odd answer");
});

test("Player: For you — seeds from what is played, YouTube's Mixes pooled, junk and what is here left out", () => {
  const DAY = 86_400_000;
  const now = new Date(2026, 11, 7, 12).getTime();
  const lib = [
    mpTrackFrom("D:/M/Aya - One [aaaaaaaaaaa].mp3", 1, now - 9 * DAY),
    mpTrackFrom("D:/M/Aya - Two.mp3", 1, now - 8 * DAY),
    mpTrackFrom("D:/M/Rin - Gurenge.mp3", 1, now - 7 * DAY),
    mpTrackFrom("D:/M/Mika - Old.mp3", 1, now - 6 * DAY),
    mpTrackFrom("D:/M/Neo - New.mp3", 1, now - 1 * DAY),
  ];
  const h = mxEmpty();
  for (let i = 0; i < 6; i++) mxNote(h, lib[0].path, now - 2 * DAY); // Aya: a lot, lately
  for (let i = 0; i < 3; i++) mxNote(h, lib[1].path, now - DAY); // Aya again: the same artist, not a second seed
  for (let i = 0; i < 9; i++) mxNote(h, lib[3].path, now - 120 * DAY); // Mika: more plays, but months ago
  mxNote(h, lib[2].path, now - DAY);
  const seeds = rcSeeds(lib, h, now, 3);
  const names = seeds.map((s) => s.path.split("/").pop());
  ok(seeds[0] === lib[0], `played most and lately first: ${names}`);
  ok(new Set(seeds.map((s) => s.artist)).size === seeds.length, `one an artist: ${names}`);
  ok(seeds.indexOf(lib[2]) >= 0 && seeds.indexOf(lib[2]) < (seeds.indexOf(lib[3]) < 0 ? 99 : seeds.indexOf(lib[3])), `an old favourite weighs less than a play yesterday: ${names}`);
  ok(seeds.length === 3, `three asked, three given: ${names}`);
  ok(rcSeeds(lib, mxEmpty(), now, 1)[0] === lib[4], "nothing played yet: the newest track");
  ok(rcMixArgs("dQw4w9WgXcQ").includes("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ") && rcMixArgs("x").includes("--flat-playlist"), "a Mix is its RD list, read flat");

  ok(rcJunk({ title: "Gurenge (Reaction)", duration: 300 }) && rcJunk({ title: "Реакция на опенинг", duration: 300 }), "reactions are not tracks");
  ok(rcJunk({ title: "Lofi 3 hours", duration: 0 }) && rcJunk({ title: "Song", duration: 3 * 3600 }) && rcJunk({ title: "Song #shorts", duration: 20 }), "an hour of something, a Short");
  ok(rcJunk({ title: "Song", duration: 200 }, true), "a stream");
  ok(!rcJunk({ title: "LiSA - Gurenge (Official Video)", duration: 240 }) && !rcJunk({ title: "Ado - Show", duration: 190 }), "a song is a song");
  ok(rcSongKey("LiSA - Gurenge (Official Video) [4K]") === rcSongKey("lisa gurenge"), `a title boiled down: ${rcSongKey("LiSA - Gurenge (Official Video) [4K]")}`);

  const e = (id: string, title: string, author: string, duration = 200, live_status?: string) => ({ id, title, channel: author, duration, ie_key: "Youtube", url: `https://www.youtube.com/watch?v=${id}`, live_status });
  const mixA = rcEntries({ _type: "playlist", entries: [e("aaaaaaaaaaa", "Aya - One", "Aya"), e("bbbbbbbbbbb", "Kin - Bloom", "Kin"), e("ccccccccccc", "Sol - Rise", "Sol"), e("lllllllllll", "Live now", "Sol", 200, "is_live"), e("rrrrrrrrrrr", "Rin - Gurenge (Official Video)", "Rin")] });
  ok(mixA.length === 5 && mixA[3].live && !mixA[1].live, "a Mix's videos, the live one marked");
  const mixB = rcEntries({ _type: "playlist", entries: [e("ddddddddddd", "Uta - Sea", "Uta"), e("eeeeeeeeeee", "Uta - Sea (Lyrics)", "Uta Fan"), e("ccccccccccc", "Sol - Rise", "Sol"), e("nnnnnnnnnnn", "Noo - Nope", "Noo")] });
  const leave = { ids: new Set(["aaaaaaaaaaa", "nnnnnnnnnnn"]), songs: rcSongs(lib) };
  const recs = rcRank([{ seed: "Aya — One", entries: mixA }, { seed: "Rin — Gurenge", entries: mixB }], leave, now);
  const ids = recs.map((r) => r.hit.id.slice(3));
  ok(ids[0] === "ccccccccccc" && recs[0].by === 2 && recs[0].from.length === 2, `what both seeds bring goes first: ${ids}`);
  ok(!ids.includes("aaaaaaaaaaa") && !ids.includes("nnnnnnnnnnn"), `here already, or turned down: left out (${ids})`);
  ok(!ids.includes("rrrrrrrrrrr"), `a song in the library under another upload: left out (${ids})`);
  ok(!ids.includes("lllllllllll"), "the stream: left out");
  ok(ids.filter((x) => x === "ddddddddddd" || x === "eeeeeeeeeee").length === 1, `the same song twice (a lyrics upload): once (${ids})`);
  ok(rcRank([{ seed: "s", entries: mixA }], { ids: new Set(), songs: new Set() }, now, 2).length === 2, "no more than asked");
  const one = rcEntries({ _type: "playlist", entries: Array.from({ length: 8 }, (_, i) => e(`w${String(i).padStart(10, "0")}`, `Song ${"ABCDEFGH"[i]}`, i < 6 ? (i % 2 ? "The Weeknd - Topic" : "TheWeekndVEVO") : `Other ${i}`)) });
  const capped = rcRank([{ seed: "s", entries: one }], { ids: new Set(), songs: new Set() }, now);
  ok(capped.length === 5 && capped.filter((r) => r.hit.author !== "Other 6" && r.hit.author !== "Other 7").length === 3, `one artist at most three times (its uploads as one): ${capped.map((r) => r.hit.author)}`);
  ok(rcAuthorKey("The Weeknd - Topic") === rcAuthorKey("TheWeekndVEVO") && rcAuthorKey("LiSA Official") === "lisa", "an uploader boiled down");
  ok(rcIsMix({ _type: "playlist", entries: [1, 2, 3] }) && !rcIsMix({ _type: "video", id: "x" }), "the video alone is not a Mix (asked again)");

  const kept = rcFrom(JSON.parse(JSON.stringify({ day: mxDayOf(now), at: now, seeds: ["Aya — One"], recs })));
  ok(!!kept && kept.recs.length === recs.length && !rcStale(kept, now) && rcStale(kept, now + DAY) && rcStale(null, now), "kept a day, made anew the next");
  ok(rcFrom("junk") === null && rcFrom({ day: 1, recs: [{ nope: 1 }] })!.recs.length === 0, "anything else read back: nothing");

  // "pick again": another draw of the seeds, and what was shown already goes after the rest
  ok(JSON.stringify(rcSeeds(lib, h, now, 3, 0)) === JSON.stringify(seeds), "no salt: the same seeds as before");
  const draws = new Set<string>();
  for (let salt = 1; salt < 40; salt += 2) {
    const d = rcSeeds(lib, h, now, 3, salt);
    ok(d.length === 3 && new Set(d.map((x) => x.artist)).size === 3, `a draw is still one an artist: ${d.map((x) => x.path)}`);
    draws.add(d.map((x) => x.path).join());
  }
  ok(draws.size > 1, `other draws give other seeds (${draws.size})`);
  const fresh0 = rcSeeds(lib, mxEmpty(), now, 2, 7);
  ok(fresh0.length === 2, "a draw with nothing played: still seeds");
  const seen = new Set(ids.slice(0, 2));
  const again = rcRank([{ seed: "Aya — One", entries: mixA }, { seed: "Rin — Gurenge", entries: mixB }], { ...leave, seen }, now);
  const aIds = again.map((r) => r.hit.id.slice(3));
  ok(aIds.length === ids.length && aIds.slice(-2).every((x) => seen.has(x)) && !seen.has(aIds[0]), `what was seen goes last: ${aIds} (before: ${ids})`);
});

test("Player: For you goes on page after page — nothing twice, no artist all over it", () => {
  const rec = (id: string, title: string, author: string) => ({ hit: { id: `yt:${id.padEnd(11, "x")}`, source: "youtube" as const, title, author, url: `https://youtu.be/${id}`, kind: "audio" as const }, by: 1, from: ["s"] });
  const have = [rec("a1", "Ado - Usseewa", "Ado"), rec("a2", "Ado - Show", "Ado"), rec("l1", "LiSA - Gurenge", "LiSA")];
  const page = [
    rec("a1", "Ado - Usseewa", "Ado"), // there already
    rec("z9", "Ado - Usseewa (Official Video)", "Ado Official"), // the same song, another upload
    rec("a3", "Ado - Odo", "AdoVEVO"), // a third of Ado: kept (cap 3)
    rec("a4", "Ado - Readymade", "Ado - Topic"), // a fourth: left out
    rec("y1", "YOASOBI - Idol", "YOASOBI"),
    rec("y1", "YOASOBI - Idol", "YOASOBI"), // twice in the page
  ];
  const add = rcJoin(have, page, 3);
  ok(add.map((x) => x.hit.id.slice(3, 5)).join(",") === "a3,y1", `the page after the list: ${add.map((x) => x.hit.id).join(",")}`);
  const lv = rcLeaveOf(have);
  ok(lv.ids.length === 3 && lv.ids[0] === "a1xxxxxxxxx", `the videos left out of the next page: ${lv.ids}`);
  ok(lv.songs.includes(rcSongKey("LiSA LiSA - Gurenge")) && lv.songs.includes(rcSongKey("LiSA - Gurenge")), "and their songs");
  // the next page's Mixes ranked with them left out: what the list has does not come again
  const ranked = rcRank([{ seed: "s", entries: page.map((x) => ({ hit: x.hit, live: false })) }], { ids: new Set(lv.ids), songs: new Set(lv.songs) }, Date.now());
  ok(!ranked.some((x) => ["a1", "z9"].includes(x.hit.id.slice(3, 5))), `left out when ranked: ${ranked.map((x) => x.hit.id).join(",")}`);
});

test("Player: the downloads moved to another disk — playlists, history and folders follow the files", () => {
  const from = "C:\\Users\\me\\Music\\NekoVideo";
  const to = "E:\\Music\\Neko";
  const a = `${from}\\Ado - Show [pgXpM4l_MwI].mp3`;
  const b = `${from}\\Аниме\\LiSA - Gurenge.mp3`;
  const mine = "D:\\My\\song.flac";
  const m = mvMap([
    { from: a, to: `${to}\\Ado - Show [pgXpM4l_MwI].mp3` },
    { from: b, to: `${to}\\Аниме\\LiSA - Gurenge.mp3` },
  ]);
  ok(mvTo(m, a.replace(/\\/g, "/").toUpperCase()) === `${to}\\Ado - Show [pgXpM4l_MwI].mp3`, "found whatever the slashes and the case");
  ok(mvTo(m, mine) === mine, "a file not moved keeps its path");
  ok(mvInDir(b, from) && mvInDir(from + "\\", from) && !mvInDir("C:\\Users\\me\\Music\\NekoVideo2\\x.mp3", from), "inside a folder (not a folder of a longer name)");

  const saved = {
    folders: ["D:\\My", from, `${from}\\Аниме`],
    playlists: [{ id: "p", name: "Мой", paths: [mine, b, a] }],
    dlDir: "",
    last: { path: b, time: 42 },
    volume: 0.5,
  };
  const s1 = mvSaved(saved, m, from, to, true);
  ok(s1.folders.join("|") === `D:\\My|${to}`, `the folder replaced, the one inside it with it: ${s1.folders}`);
  ok(s1.dlDir === to && s1.volume === 0.5, "downloads go to the new folder; the rest kept");
  ok(s1.playlists[0].paths.join("|") === [mine, `${to}\\Аниме\\LiSA - Gurenge.mp3`, `${to}\\Ado - Show [pgXpM4l_MwI].mp3`].join("|"), "a playlist's order kept, its files at their new places");
  ok(s1.last!.path === `${to}\\Аниме\\LiSA - Gurenge.mp3` && s1.last!.time === 42, "the last track follows");
  ok(saved.playlists[0].paths[1] === b, "the old settings are not changed in place");
  const s2 = mvSaved(saved, m, from, to, false);
  ok(s2.folders.includes(from) && s2.folders.includes(to), `stopped half way: both folders kept (${s2.folders})`);
  const s3 = mvSaved({ ...saved, folders: ["E:\\Music"] }, m, from, to, true);
  ok(s3.folders.join("|") === "E:\\Music", `the new folder inside one of the library already: not added twice (${s3.folders})`);

  const h = { n: { [a]: 3, [mine]: 1 }, t: { [a]: 100, [mine]: 50 }, recent: [a, mine, b] };
  const h2 = mvHist(h, m);
  ok(h2.n[`${to}\\Ado - Show [pgXpM4l_MwI].mp3`] === 3 && h2.n[mine] === 1 && !(a in h2.n), "plays follow the file");
  ok(h2.recent[0] === `${to}\\Ado - Show [pgXpM4l_MwI].mp3` && h2.recent.length === 3, "the recent ones in their order");
  const d = mvKeys({ [a]: 200, [`${to}\\Ado - Show [pgXpM4l_MwI].mp3`]: 201 }, m);
  ok(Object.keys(d).length === 1, `a key moved onto one there: one kept (${JSON.stringify(d)})`);
});

test("Player: listening history and the home page's mixes", () => {
  // the history: counted, the latest first, kept short, and read back from anything
  const h = mxEmpty();
  mxNote(h, "a", 1000);
  mxNote(h, "b", 2000);
  mxNote(h, "a", 3000);
  ok(h.recent.join() === "a,b" && h.n.a === 2 && h.n.b === 1 && h.t.a === 3000, `played twice, first again: ${JSON.stringify(h)}`);
  for (let i = 0; i < mxRecentMax + 10; i++) mxNote(h, `x${i}`, 4000 + i);
  ok(h.recent.length === mxRecentMax && h.recent[0] === `x${mxRecentMax + 9}`, "the recent ones are kept short");
  ok(JSON.stringify(mxFrom(null)) === JSON.stringify(mxEmpty()) && JSON.stringify(mxFrom("junk")) === JSON.stringify(mxEmpty()), "nothing kept: empty");
  const back = mxFrom({ n: { a: 2, b: "x", c: -1 }, t: { a: 5 }, recent: ["a", 7, "b"] });
  ok(JSON.stringify(back) === JSON.stringify({ n: { a: 2 }, t: { a: 5 }, recent: ["a", "b"] }), `only what makes sense is read back: ${JSON.stringify(back)}`);

  // a library: three by one artist, three by another, two clips, dated over several days
  const DAY = 86_400_000;
  const now = new Date(2026, 11, 7, 12).getTime();
  const lib = [
    mpTrackFrom("D:/M/Aya - One.mp3", 1, now - 9 * DAY),
    mpTrackFrom("D:/M/Aya - Two.mp3", 1, now - 8 * DAY),
    mpTrackFrom("D:/M/Aya - Three.mp3", 1, now - 7 * DAY),
    mpTrackFrom("D:/M/Rin - Four.flac", 1, now - 6 * DAY),
    mpTrackFrom("D:/M/Rin - Five.flac", 1, now - 5 * DAY),
    mpTrackFrom("D:/M/Rin - Six.flac", 1, now - 4 * DAY),
    mpTrackFrom("D:/M/Clip one.mp4", 1, now - 2 * DAY),
    mpTrackFrom("D:/M/Clip two.webm", 1, now - DAY),
  ];
  ok(mxBuild([], mxEmpty(), now).length === 0, "no library, no mixes");
  const fresh = mxBuild(lib, mxEmpty(), now);
  const ids = (ms: { id: string }[]) => ms.map((m) => m.id).join();
  // nothing played yet: no "favourites" and no "forgotten" (that would be the whole library); two clips are too few
  ok(ids(fresh) === "day,artist:Aya,artist:Rin,fresh", `with no history: ${ids(fresh)}`);
  const day = fresh[0];
  ok(day.paths.length === lib.length && new Set(day.paths).size === lib.length, "the day's mix has every track once");
  ok(JSON.stringify(mxBuild(lib, mxEmpty(), now + 3600_000)[0].paths) === JSON.stringify(day.paths), "the same all day");
  ok(mxDayOf(now) === 20261207 && mxDayOf(now + DAY) === 20261208, "the day's number");
  ok(fresh[3].paths[0] === "D:/M/Clip two.webm" && fresh[3].paths.length === 8, "new: the newest first");
  ok(fresh[1].artist === "Aya" && fresh[1].paths.every((p) => p.includes("Aya - ")), "an artist's mix is only that artist");

  // Rin played most, one Aya track long ago: Rin first, favourites, and the forgotten (old, then never played)
  const hh = mxEmpty();
  for (const p of ["D:/M/Rin - Four.flac", "D:/M/Rin - Four.flac", "D:/M/Rin - Five.flac", "D:/M/Rin - Five.flac", "D:/M/Rin - Six.flac", "D:/M/Rin - Six.flac"]) mxNote(hh, p, now - DAY);
  mxNote(hh, "D:/M/Aya - One.mp3", now - mxForgottenAfter - DAY);
  const more = mxBuild(lib, hh, now);
  ok(ids(more) === "day,artist:Rin,artist:Aya,loved,forgotten,fresh", `with a history: ${ids(more)}`);
  const loved = more.find((m) => m.id === "loved")!;
  ok(loved.paths.length === 3 && loved.paths.every((p) => p.includes("Rin - ")), `favourites: played twice or more: ${loved.paths.join()}`);
  const forgotten = more.find((m) => m.id === "forgotten")!;
  ok(forgotten.paths[0] === "D:/M/Aya - One.mp3" && forgotten.paths.length === 5 && !forgotten.paths.some((p) => p.includes("Rin - ")), `forgotten: ${forgotten.paths.join()}`);
  ok(more[0].paths.filter((p) => p.includes("Rin - ")).length === 3, "the day's mix keeps the favourites");

  // the clips, once there are enough of them
  const clips = mxBuild([...lib, mpTrackFrom("D:/M/Clip three.mkv", 1, now)], mxEmpty(), now).find((m) => m.id === "clips");
  ok(!!clips && clips.paths[0] === "D:/M/Clip three.mkv" && clips.paths.length === 3, "clips: the videos, newest first");
  // a library that arrived all at once has nothing new to tell
  ok(!mxBuild(lib.map((t) => ({ ...t, modified: now })), mxEmpty(), now).some((m) => m.id === "fresh"), "no 'new' without dates that differ");
});

interface Result {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}
async function run() {
  const out = document.getElementById("out")!;
  const results: Result[] = [];
  const only = new URLSearchParams(location.search).get("only");
  for (const [name, fn] of tests) {
    if (only && !name.includes(only)) continue;
    const t0 = performance.now();
    let r: Result;
    try {
      await fn();
      r = { name, ok: true, ms: performance.now() - t0 };
    } catch (e) {
      r = { name, ok: false, ms: performance.now() - t0, error: e instanceof Fail ? e.message : e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e) };
    }
    setDeep(false);
    results.push(r);
    const row = document.createElement("div");
    row.className = r.ok ? "pass" : "fail";
    row.textContent = `${r.ok ? "✓" : "✗"} ${name} (${Math.round(r.ms)} ms)`;
    out.append(row);
    if (r.error) {
      const pre = document.createElement("pre");
      pre.textContent = r.error;
      out.append(pre);
    }
  }
  (window as unknown as { __results: Result[] }).__results = results;
}
void run();
