// Builds three.js objects from the 3D tab's scene data (model.ts) and keeps them in step with it. Used by the
// viewport (with helpers for lights and cameras, and the shading modes) and by the final render (a separate build
// with the render subdivision levels and no helpers).
import * as THREE from "three";
import { FogVolumeMaterial } from "three-gpu-pathtracer";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";
import { fileUrl } from "../backend";
import { byId, finalMesh, modsKey, type MatData, type Obj3, type ParticleSet, type Scene3, type World } from "./model";
import { hairGeometry, particlesAt, strandTubes, type PFrame } from "./particles";
import { hairAt } from "./hairdyn";
import { worldAt } from "./sim";
import { bounds, clone, cube, triangulate, type MeshData } from "./mesh";
import { addTangents, applyNodes, initNodeDisplace } from "./bake";
import { applyToon } from "./npr";
import { applySss } from "./sss";
import { smartProject } from "./uv";
import { decimate, modDeps, setPictureUrl } from "./mods";
import { bgMods, bgSafe, isHeavy, noteTime } from "./modbg";
import { collShown, instanceMembers } from "./collections";
import { instTime, memberAt, memberKey, memberMoves } from "./crowd";
import { hidesHost, instancesOf, isGen, mergeCopies } from "./geonodes";
import { fluidStamp, liquidAt, smokeAt, type SmokeFrame } from "./fluid";
import { followLight, volumeMaterial, volumeTexture } from "./volume";
import { objWorld } from "./cons";
import { mixShapes } from "./shapes";
import { eyeIn, GPView } from "./gpencil";
import { clothAt, clothStamp } from "./cloth";
import { metaHelper, metaStamp } from "./meta";
import { boneEdges, boneLen, boneShape, deform, deformKey, poseMatrices, weightColor } from "./rig";

export type Shading = "solid" | "material" | "rendered" | "wire";

export interface Item {
  id: string;
  kind: Obj3["kind"];
  group: THREE.Group;
  mesh?: THREE.Mesh;
  light?: THREE.Light;
  cam?: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  helper?: THREE.LineSegments;
  proxy?: THREE.Mesh;
  geomKey?: string;
  helperKey?: string;
  real?: THREE.MeshPhysicalMaterial;
  solid?: THREE.MeshStandardMaterial;
  wire?: THREE.MeshBasicMaterial;
  /** shadow catcher: only the shadows falling on it */
  catcher?: THREE.ShadowMaterial;
  /** seen only by its shadows */
  ghost?: THREE.MeshBasicMaterial;
  /** weight paint look */
  paint?: THREE.MeshStandardMaterial;
  /** loose edges (lattices, paths): drawn and picked as lines */
  lines?: THREE.LineSegments;
  /** particle systems and hair: what draws each */
  parts?: Map<string, Part>;
  /** generator modifiers' copies: one draw per source object */
  insts?: Map<string, Part>;
  /** a fluid domain: its box outline, and a smoke domain's volume and grid picture */
  fbox?: THREE.LineSegments;
  vol?: THREE.Mesh;
  volTex?: THREE.Data3DTexture;
  volKey?: string;
  /** an empty showing a collection: one mesh per object of it */
  cinst?: Map<string, Part>;
  /** a Grease Pencil object's strokes */
  gpv?: GPView;
  /** a fire's light on the scene around it */
  fire?: THREE.PointLight;
  /** armature: each bone's shape, outline and pick shape */
  bones?: Map<string, { solid: THREE.Mesh; wire: THREE.LineSegments; proxy: THREE.Mesh; mat: THREE.MeshBasicMaterial; line: THREE.LineBasicMaterial }>;
}

/** How the bones of the armature being worked on are drawn. */
export interface BoneLook {
  arm: string;
  mode: "edit" | "pose";
  /** edit: selected joints ("<bone>:h"/":t"); pose: selected bones */
  sel: Set<string>;
  active: string | null;
}

export interface BuildOpts {
  /** final render: render subdivision, no helpers, hidden-from-render objects left out */
  render: boolean;
  shading: Shading;
  /** the object in edit mode (drawn without its modifiers) */
  editing?: string | null;
  /** called when a texture or environment finishes loading */
  onLoad?: () => void;
  /** aspect of the render frame, for the camera outlines */
  aspect?: number;
  /** the mesh in weight paint mode and the bone whose weights show */
  weights?: { id: string; bone: string | null } | null;
  /** the armature being edited or posed */
  bones?: BoneLook | null;
  /** a UV test grid on every mesh (solid and material views) */
  checker?: boolean;
  /** where the viewer is (the viewport's eye): levels of detail go by it instead of the scene's camera */
  eye?: [number, number, number];
  /** a render drawn by the rasterizer: copies stay instances on the GPU (the path tracer needs them merged) */
  instanced?: boolean;
  /** heavy modifier stacks may be worked out in the background (the viewport); `onMesh` when one comes */
  background?: boolean;
  onMesh?: () => void;
}

const DEG = Math.PI / 180;
// pictures for the displace modifier load through the same URLs as textures; it can read node graphs too
setPictureUrl((s) => srcUrl(s));
initNodeDisplace((src, lin) => texture(src, lin));

export type MapSlot = "map" | "normalMap" | "roughnessMap" | "metalnessMap";
/** A map being painted on (texpaint.ts): shown in place of the material's own until the stroke ends. */
const liveMaps = new WeakMap<MatData, Partial<Record<MapSlot, THREE.Texture>>>();
export function setLiveMap(md: MatData, t: THREE.Texture | null, slot: MapSlot = "map") {
  const m = liveMaps.get(md) ?? {};
  if (t) m[slot] = t;
  else delete m[slot];
  liveMaps.set(md, m);
}

/** Sets a physical material from the scene's material settings. */
export function fillMat(r: THREE.MeshPhysicalMaterial, md: MatData, onLoad?: () => void) {
  r.color.set(md.color);
  r.metalness = md.metal;
  r.roughness = md.rough;
  r.emissive.set(md.emissive);
  r.emissiveIntensity = md.emit;
  r.transmission = md.transmission;
  r.ior = md.ior;
  r.thickness = md.transmission > 0 ? 0.5 : 0;
  r.clearcoat = md.clearcoat;
  r.sheen = md.sheen;
  r.opacity = md.opacity;
  r.transparent = md.opacity < 1;
  r.side = md.doubleSided ? THREE.DoubleSide : THREE.FrontSide;
  r.wireframe = !!md.wire;
  const tile = md.tile ?? 1;
  const live = liveMaps.get(md);
  const setMap = (slot: MapSlot, src: string | undefined, linear: boolean) => {
    const t = live?.[slot] ?? (src ? texture(src, linear, onLoad) : null);
    if (t) t.repeat.set(tile, tile);
    if (r[slot] !== t) {
      r[slot] = t;
      r.needsUpdate = true;
    }
  };
  setMap("map", md.map, false);
  setMap("normalMap", md.normalMap, true);
  setMap("roughnessMap", md.roughMap, true);
  setMap("metalnessMap", md.metalMap, true);
  // a glowing picture (a screen): the colour map lights itself
  const em = md.emitPic ? texture(md.emitPic, false, onLoad) : md.emitMap ? r.map : null;
  if (r.emissiveMap !== em) {
    r.emissiveMap = em;
    r.needsUpdate = true;
  }
}

// ------------------------------------------------------------ textures (shared by every build)

const texCache = new Map<string, THREE.Texture>();
const waiting = new Map<string, Set<() => void>>();

export const srcUrl = (s: string) => (/^(data:|blob:|https?:|asset:|tauri:)/.test(s) ? s : fileUrl(s));

/** A picture made here (a painted texture) goes into the cache as it is, so it shows without loading again. */
export function primeTexture(src: string, cv: HTMLCanvasElement, linear = false) {
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  texCache.get(`${linear ? "L" : "S"}${src}`)?.dispose();
  texCache.set(`${linear ? "L" : "S"}${src}`, t);
}

/** A picture as a texture (loaded once); `linear` for data maps (normal, roughness). */
export function texture(src: string, linear: boolean, onLoad?: () => void): THREE.Texture {
  const key = `${linear ? "L" : "S"}${src}`;
  let t = texCache.get(key);
  if (t) {
    if (onLoad && waiting.has(key)) waiting.get(key)!.add(onLoad);
    return t;
  }
  const cbs = new Set<() => void>(onLoad ? [onLoad] : []);
  waiting.set(key, cbs);
  const fin = () => {
    waiting.delete(key);
    cbs.forEach((f) => f());
  };
  t = new THREE.TextureLoader().load(srcUrl(src), fin, undefined, fin);
  t.colorSpace = linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  texCache.set(key, t);
  return t;
}

const envCache = new Map<string, THREE.Texture>();
const envLoading = new Set<string>();

/** Pictures still loading (the final render waits for them). */
export const loading = () => waiting.size + envLoading.size;

/** The world's light: the HDRI (equirectangular) when set, otherwise a plain texture of the world colour. */
export function worldEnv(w: World, onLoad?: () => void): THREE.Texture {
  if (w.hdri) {
    let t = envCache.get(w.hdri);
    if (!t) {
      const url = srcUrl(w.hdri);
      const name = (w.hdriName ?? w.hdri).toLowerCase();
      const key = w.hdri;
      envLoading.add(key);
      const done = () => {
        envLoading.delete(key);
        onLoad?.();
      };
      t = name.endsWith(".hdr")
        ? new RGBELoader().load(url, done, undefined, done)
        : name.endsWith(".exr")
          ? new EXRLoader().load(url, done, undefined, done)
          : new THREE.TextureLoader().load(
              url,
              (x) => {
                x.colorSpace = THREE.SRGBColorSpace;
                done();
              },
              undefined,
              done,
            );
      t.mapping = THREE.EquirectangularReflectionMapping;
      envCache.set(w.hdri, t);
    }
    return t;
  }
  const key = `color:${w.color}`;
  let t = envCache.get(key);
  if (!t) {
    const c = new THREE.Color(w.color);
    const data = new Float32Array(8 * 4 * 4);
    for (let i = 0; i < 32; i++) data.set([c.r, c.g, c.b, 1], i * 4);
    const d = new THREE.DataTexture(data, 8, 4, THREE.RGBAFormat, THREE.FloatType);
    d.mapping = THREE.EquirectangularReflectionMapping;
    d.needsUpdate = true;
    t = d;
    envCache.set(key, t);
  }
  return t;
}

// ------------------------------------------------------------ helper outlines

const HELPER = 0x111111;

function lines(pts: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  return g;
}

function circle(r: number, plane: "xy" | "xz" | "yz", n = 24, z = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2,
      b = ((i + 1) / n) * Math.PI * 2;
    const p = (t: number) => (plane === "xy" ? [r * Math.cos(t), r * Math.sin(t), z] : plane === "xz" ? [r * Math.cos(t), z, r * Math.sin(t)] : [z, r * Math.cos(t), r * Math.sin(t)]);
    out.push(...p(a), ...p(b));
  }
  return out;
}

function helperGeom(o: Obj3, aspect: number): THREE.BufferGeometry {
  if (o.meta) return lines(metaHelper(o.meta));
  if (o.kind === "camera") {
    const c = o.cam!;
    const d = 1.2;
    const hh = c.ortho ? c.orthoSize / 2 : Math.tan((c.fov * DEG) / 2) * d;
    const hw = hh * aspect;
    const z = -d;
    const apex = c.ortho ? null : [0, 0, 0];
    const corners = [
      [-hw, -hh, z],
      [hw, -hh, z],
      [hw, hh, z],
      [-hw, hh, z],
    ];
    const p: number[] = [];
    for (let i = 0; i < 4; i++) p.push(...corners[i], ...corners[(i + 1) % 4]);
    if (apex) for (const k of corners) p.push(...apex, ...k);
    else for (const k of corners) p.push(k[0], k[1], 0, ...k);
    // the "up" triangle above the frame
    p.push(-hw * 0.5, hh * 1.1, z, hw * 0.5, hh * 1.1, z, hw * 0.5, hh * 1.1, z, 0, hh * 1.6, z, 0, hh * 1.6, z, -hw * 0.5, hh * 1.1, z);
    return lines(p);
  }
  if (o.kind === "light") {
    const l = o.light!;
    const p: number[] = [...circle(0.15, "xy"), ...circle(0.15, "xz"), ...circle(0.15, "yz")];
    if (l.type === "sun") {
      p.push(0, 0, 0, 0, 0, -2.5);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        p.push(Math.cos(a) * 0.22, Math.sin(a) * 0.22, 0, Math.cos(a) * 0.38, Math.sin(a) * 0.38, 0);
      }
    } else if (l.type === "spot") {
      const d = 2;
      const r = Math.tan(Math.min(89, l.angle / 2) * DEG) * d;
      p.push(...circle(r, "xy", 32, -d));
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2;
        p.push(0, 0, 0, Math.cos(a) * r, Math.sin(a) * r, -d);
      }
    } else if (l.type === "area") {
      const s = l.size / 2;
      p.push(-s, -s, 0, s, -s, 0, s, -s, 0, s, s, 0, s, s, 0, -s, s, 0, -s, s, 0, -s, -s, 0, 0, 0, 0, 0, 0, -1);
    }
    return lines(p);
  }
  // empty: plain axes
  return lines([-1, 0, 0, 1, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, -1, 0, 0, 1]);
}

const proxyGeom = new THREE.SphereGeometry(0.28, 8, 6);
const BONE_SOLID = boneShape();
const BONE_EDGES = boneEdges();

let checker: THREE.Texture | null = null;
/** A UV test grid: coloured squares with letters and numbers, to see stretching and seams. */
export function checkerTexture(): THREE.Texture {
  if (checker) return checker;
  const n = 1024,
    cells = 8;
  const c = document.createElement("canvas");
  c.width = c.height = n;
  const g = c.getContext("2d")!;
  const s = n / cells;
  for (let y = 0; y < cells; y++)
    for (let x = 0; x < cells; x++) {
      const hue = ((x + y * cells) * 360) / (cells * cells);
      g.fillStyle = `hsl(${hue} 55% ${(x + y) % 2 ? 62 : 48}%)`;
      g.fillRect(x * s, y * s, s, s);
      g.fillStyle = "rgba(255,255,255,0.85)";
      g.font = `600 ${s * 0.32}px Inter, sans-serif`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(`${String.fromCharCode(65 + x)}${cells - y}`, x * s + s / 2, y * s + s / 2);
    }
  g.strokeStyle = "rgba(0,0,0,0.35)";
  g.lineWidth = 2;
  for (let i = 0; i <= cells * 4; i++) {
    g.beginPath();
    g.moveTo((i * s) / 4, 0);
    g.lineTo((i * s) / 4, n);
    g.moveTo(0, (i * s) / 4);
    g.lineTo(n, (i * s) / 4);
    g.stroke();
  }
  checker = new THREE.CanvasTexture(c);
  checker.colorSpace = THREE.SRGBColorSpace;
  checker.wrapS = checker.wrapT = THREE.RepeatWrapping;
  checker.anisotropy = 8;
  return checker;
}
const proxyMat = new THREE.MeshBasicMaterial({ visible: false });

// ------------------------------------------------------------ the builder

// ------------------------------------------------------------ particles

interface Part {
  obj: THREE.Mesh;
  key: string;
  baseKey: string;
  base?: THREE.BufferGeometry;
  mat: THREE.MeshPhysicalMaterial;
  /** its geometry belongs to the builder's meshes of members at a time (not its own to dispose) */
  keep?: boolean;
}

function dropPart(p: Part) {
  p.obj.removeFromParent();
  if (!p.keep) {
    if (p.obj.geometry !== p.base) p.obj.geometry.dispose();
    p.base?.dispose();
  }
  p.mat.dispose();
  (p.obj as THREE.InstancedMesh).dispose?.();
}

/** One particle's shape at size 1: a sphere, a cube or another object's mesh. */
function partBase(ps: ParticleSet, inst: Obj3 | undefined, render: boolean, s: Scene3): THREE.BufferGeometry {
  if (ps.look === "object" && inst?.mesh) {
    const tr = triangulate(finalMesh(inst, render, false, null, s) ?? inst.mesh, inst.smooth ?? 0);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
    return g;
  }
  return (ps.look === "cube" ? new THREE.BoxGeometry(2, 2, 2) : new THREE.IcosahedronGeometry(1, render ? 2 : 1)).toNonIndexed();
}

/** Which level of detail an object shows: the last one whose distance its distance from the scene's camera passes. */
export function lodLevel(s: Scene3, ob: Obj3, eye?: [number, number, number]): number {
  const cam = byId(s, s.cam);
  if ((!cam && !eye) || !ob.lod?.length) return -1;
  const from = eye ? new THREE.Vector3(...eye) : new THREE.Vector3().setFromMatrixPosition(objWorld(s, cam!));
  const d = from.distanceTo(new THREE.Vector3().setFromMatrixPosition(objWorld(s, ob)));
  let best = -1,
    bd = -Infinity;
  ob.lod.forEach((l, i) => {
    if (d >= l.dist && l.dist > bd) (best = i), (bd = l.dist);
  });
  return best;
}

/** A generator's source object as the geometry its copies share (its modifiers applied, its own place left out). */
/** A mesh's bounding box, as a mesh (a heavy mesh's stand-in). */
function boxOf(m: MeshData): MeshData {
  const b = bounds(m);
  if (!b) return m;
  const c = cube(0.5);
  for (let i = 0; i < c.v.length; i += 3)
    for (let k = 0; k < 3; k++) c.v[i + k] = b.min[k] + (c.v[i + k] + 0.5) * Math.max(1e-6, b.max[k] - b.min[k]);
  return c;
}

/** A short key for a long one. */
function hashKey(s: string): string {
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = (Math.imul(b, 33) + c) | 0;
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}${s.length}`;
}

/** A collection member's mesh as it stands: its shape keys mixed and bent by its bones too. */
/** The mesh as posed (shape keys, bones) and after its modifiers. */
function posedMesh(src: Obj3, render: boolean, s: Scene3): MeshData {
  const shaped = src.shapes?.length ? mixShapes(src) : null;
  const base = src.skin ? deform(s, src, shaped ?? src.mesh!) : shaped;
  return finalMesh(src, render, false, base, s) ?? src.mesh!;
}

/** A mesh as drawn (its faces in triangles, smoothed as asked). */
function meshGeometry(m: MeshData, smooth: number): THREE.BufferGeometry {
  const tr = triangulate(m, smooth);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
  return g;
}

/** The level of detail of a member's copy `d` away from the eye (-1: all of it). */
function lodAt(m: Obj3, d: number): number {
  let best = -1,
    bd = -Infinity;
  (m.lod ?? []).forEach((l, i) => {
    if (d >= l.dist && l.dist > bd) (best = i), (bd = l.dist);
  });
  return best;
}

/** Where the levels of detail are measured from: the view's eye, or the scene's camera when rendering. */
function eyeOf(s: Scene3, o: Pick<BuildOpts, "render" | "eye">): THREE.Vector3 | null {
  if (!o.render && o.eye) return new THREE.Vector3(...o.eye);
  const cam = byId(s, s.cam);
  return cam ? new THREE.Vector3().setFromMatrixPosition(objWorld(s, cam)) : null;
}

/** The levels of detail the collection instances' copies show from the eye, as a key (the view rebuilds when it changes). */
export function instLodSig(s: Scene3, eye: [number, number, number]): string {
  const out: number[] = [];
  const lods = new Map<string, Obj3[]>();
  const e = new THREE.Vector3(...eye);
  for (const o of s.objs) {
    if (!o.instOf) continue;
    let ms = lods.get(o.instOf);
    if (!ms) lods.set(o.instOf, (ms = instanceMembers(s, o.instOf).filter((m) => m.lod?.length)));
    if (!ms.length) continue;
    const d = e.distanceTo(new THREE.Vector3().setFromMatrixPosition(objWorld(s, o)));
    for (const m of ms) out.push(lodAt(m, d));
  }
  return out.join("");
}

function posedGeometry(src: Obj3, render: boolean, s: Scene3): THREE.BufferGeometry {
  const tr = triangulate(posedMesh(src, render, s), src.smooth ?? 0);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
  return g;
}

function sourceGeometry(src: Obj3, render: boolean, s: Scene3): THREE.BufferGeometry {
  const tr = triangulate(finalMesh(src, render, false, null, s) ?? src.mesh!, src.smooth ?? 0);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
  return g;
}

/** Where a smoke grid's flames are (their middle, in the domain's space) and how much flame there is (a light's strength). */
function flameOf(fr: SmokeFrame): { at: THREE.Vector3; amount: number } {
  let sum = 0,
    x = 0,
    y = 0,
    z = 0;
  const { nx, ny, nz, data } = fr;
  for (let k = 0, i = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let ii = 0; ii < nx; ii++, i++) {
        const f = data[i * 2 + 1] / 255;
        if (f < 0.02) continue;
        sum += f;
        x += f * ii;
        y += f * j;
        z += f * k;
      }
  const sx = fr.max[0] - fr.min[0],
    sy = fr.max[1] - fr.min[1],
    sz = fr.max[2] - fr.min[2];
  if (sum <= 0) return { at: new THREE.Vector3(), amount: 0 };
  const at = new THREE.Vector3(fr.min[0] + ((x / sum + 0.5) / nx) * sx, fr.min[1] + ((y / sum + 0.5) / ny) * sy, fr.min[2] + ((z / sum + 0.5) / nz) * sz);
  // the flames' volume in cubic metres, as candela: a campfire's worth gives a warm light
  const vol = (sum / (nx * ny * nz)) * sx * sy * sz;
  return { at, amount: Math.min(5000, 150 * vol) };
}

/** All particles as one mesh (the path tracer draws plain meshes only). */
function mergeInstances(base: THREE.BufferGeometry, fr: PFrame): THREE.BufferGeometry {
  const bp = base.attributes.position.array as Float32Array;
  const bn = base.attributes.normal.array as Float32Array;
  const bu = base.attributes.uv?.array as Float32Array | undefined;
  const k = bp.length / 3;
  const pos = new Float32Array(fr.n * k * 3),
    nrm = new Float32Array(pos.length),
    uv = bu ? new Float32Array(fr.n * k * 2) : null;
  const m = new THREE.Matrix4(),
    nm = new THREE.Matrix3(),
    v = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    p = new THREE.Vector3(),
    sc = new THREE.Vector3();
  for (let i = 0; i < fr.n; i++) {
    m.compose(p.fromArray(fr.pos, i * 3), q.fromArray(fr.quat, i * 4), sc.setScalar(fr.size[i]));
    nm.getNormalMatrix(m);
    for (let j = 0; j < k; j++) {
      v.fromArray(bp, j * 3).applyMatrix4(m).toArray(pos, (i * k + j) * 3);
      v.fromArray(bn, j * 3).applyMatrix3(nm).normalize().toArray(nrm, (i * k + j) * 3);
      if (uv && bu) uv.set(bu.subarray(j * 2, j * 2 + 2), (i * k + j) * 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  if (uv) g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.computeBoundingSphere();
  return g;
}

export class Builder {
  readonly root = new THREE.Group();
  readonly items = new Map<string, Item>();
  /** collection instances drawn as one set of instances for all the empties showing a collection (by collection and member) */
  private shared = new Map<string, Part & { count: number }>();
  /** this sync's empties showing each collection */
  private using = new Map<string, Obj3[]>();
  /** the selected empties: their copies drawn by themselves (outlined), not among the instances */
  private picked = new Set<string>();
  private picks = new Map<string, THREE.Mesh>();
  private lastShared: { s: Scene3; o: BuildOpts } | null = null;
  /** collection members' meshes at the times instances show them at (shared by the instances at one time) */
  private atTime = new Map<string, { g: THREE.BufferGeometry; place: THREE.Matrix4; used: number }>();
  /** members' meshes with fewer triangles, for copies far off (by what they were made from and the share kept) */
  private lodGeo = new Map<string, { g: THREE.BufferGeometry; used: number }>();

  /** A member's mesh (as `make` gives it) keeping `ratio` of its triangles: made once. */
  private lighter(key: string, ratio: number, smooth: number, make: () => MeshData): THREE.BufferGeometry {
    const k = `${key}|${ratio}`;
    let e = this.lodGeo.get(k);
    if (!e) this.lodGeo.set(k, (e = { g: meshGeometry(decimate(make(), Math.max(0.01, ratio)), smooth), used: 0 }));
    e.used = this.syncNo;
    return e.g;
  }
  private syncNo = 0;
  /** this sync's members: whether they need working out at a time, and what that depends on */
  private memberInfo = new Map<string, { eval: boolean; moving: boolean; key: string }>();

  private member(s: Scene3, m: Obj3, render: boolean) {
    let i = this.memberInfo.get(m.id);
    if (!i) {
      const moving = memberMoves(s, m);
      const ev = moving || !!m.skin || !!m.shapes?.length;
      const key = ev ? hashKey(`${m.id}|${m.rev}|${modsKey(m.mods)}|${m.smooth}|${render}|${memberKey(s, m)}`) : "";
      this.memberInfo.set(m.id, (i = { eval: ev, moving, key }));
    }
    return i;
  }

  /** A member's mesh and place at frame `t` (made once for each time; 0 for a member that does not move). */
  private memberGeo(s: Scene3, m: Obj3, t: number, render: boolean, key: string) {
    const k = `${key}|${t}`;
    let e = this.atTime.get(k);
    if (!e) {
      const at = memberAt(s, m, t);
      e = { g: posedGeometry(at.o, render, at.s), place: objWorld(at.s, at.o), used: 0 };
      this.atTime.set(k, e);
    }
    e.used = this.syncNo;
    return e;
  }

  /** The empties selected (their instance copies get outlined); draws them again when that changed. */
  setPicked(ids: Iterable<string>) {
    const next = new Set(ids);
    if (next.size === this.picked.size && [...next].every((x) => this.picked.has(x))) return;
    this.picked = next;
    if (this.lastShared) this.updateShared(this.lastShared.s, this.lastShared.o);
  }

  /** The copies an empty shows of a collection (to outline it). */
  instanceOutlines(id: string): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const [k, m] of this.picks) if (k.endsWith(`|${id}`)) out.push(m);
    return out;
  }
  /** object groups by id; the scene's meshes carry `userData.id` for picking */
  constructor(readonly scene: THREE.Scene) {
    scene.add(this.root);
  }

  /** Turns Grease Pencil strokes towards the camera about to draw (they are flat bands facing it). */
  faceCamera(cam: THREE.Camera, heightPx = 0) {
    // a pixel's size (for strokes whose widths are pixels): at a distance of 1, or flat for an orthographic camera
    let k = 0;
    const ortho = (cam as THREE.OrthographicCamera).isOrthographicCamera === true;
    if (heightPx > 0) {
      if (ortho) {
        const oc = cam as THREE.OrthographicCamera;
        k = (oc.top - oc.bottom) / oc.zoom / heightPx;
      } else if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
        const pc = cam as THREE.PerspectiveCamera;
        k = (2 * Math.tan((pc.fov * Math.PI) / 360)) / pc.zoom / heightPx;
      }
    }
    for (const it of this.items.values()) {
      if (!it.gpv) continue;
      // in the object's space (its scale shrinks a pixel)
      const s = it.group.getWorldScale(new THREE.Vector3());
      it.gpv.face(eyeIn(cam, it.group), ortho ? k / Math.max(1e-9, (s.x + s.y + s.z) / 3) : k, ortho);
    }
  }

  /** Brings the three.js objects in line with the scene data (cheap when little changed). */
  sync(s: Scene3, o: BuildOpts) {
    const live = new Set<string>();
    this.using.clear();
    this.syncNo++;
    this.memberInfo.clear();
    for (const ob of s.objs) {
      // left out of the render, but a generator on it (a path lining copies up) still gives its copies
      const copiesOnly = o.render && (!ob.render || !collShown(s, ob, true));
      if (copiesOnly && !(ob.mods ?? []).some((m) => m.on && isGen(m))) continue;
      live.add(ob.id);
      let it = this.items.get(ob.id);
      if (!it || it.kind !== ob.kind) {
        if (it) this.drop(it);
        it = this.make(ob);
        this.items.set(ob.id, it);
      }
      this.update(it, ob, s, o);
      if (copiesOnly) {
        if (it.mesh) it.mesh.visible = false;
        if (it.lines) it.lines.visible = false;
      }
    }
    for (const [id, it] of this.items) if (!live.has(id)) this.drop(it), this.items.delete(id);
    // parents (after every group exists)
    for (const ob of s.objs) {
      const it = this.items.get(ob.id);
      if (!it) continue;
      const want = (ob.parent && this.items.get(ob.parent)?.group) || this.root;
      if (it.group.parent !== want) want.add(it.group);
    }
    this.root.updateMatrixWorld(true);
    this.updateShared(s, o);
    // the members' meshes at times no copy shows now, past a few hundred (the oldest first)
    if (this.atTime.size > 384)
      for (const [k, e] of this.atTime) {
        if (this.atTime.size <= 256) break;
        if (e.used < this.syncNo) e.g.dispose(), this.atTime.delete(k);
      }
    if (this.lodGeo.size > 384)
      for (const [k, e] of this.lodGeo) {
        if (this.lodGeo.size <= 256) break;
        if (e.used < this.syncNo) e.g.dispose(), this.lodGeo.delete(k);
      }
  }

  /**
   * The collections shown by empties, as instances: each member's mesh made once, drawn at every empty showing it
   * (where the empty is, the member where it stands from the collection's origin).
   */
  private updateShared(s: Scene3, o: BuildOpts) {
    this.lastShared = { s, o };
    const live = new Set<string>();
    const livePicks = new Set<string>();
    for (const [cid, empties] of this.using) {
      const coll = s.colls?.find((c) => c.id === cid);
      if (!coll) continue;
      const shown = empties.filter((e) => {
        for (let g: THREE.Object3D | null = this.items.get(e.id)?.group ?? null; g; g = g.parent) if (!g.visible) return false;
        return true;
      });
      const origin = new THREE.Matrix4().makeTranslation(-(coll.origin?.[0] ?? 0), -(coll.origin?.[1] ?? 0), -(coll.origin?.[2] ?? 0));
      const eye = eyeOf(s, o);
      const where = new THREE.Vector3();
      const dist = (x: Obj3) => (eye ? eye.distanceTo(where.setFromMatrixPosition(this.items.get(x.id)!.group.matrixWorld)) : 0);
      const tinted = shown.some((x) => x.instTint);
      const tint = new THREE.Color();
      for (const m of instanceMembers(s, cid)) {
        const info = this.member(s, m, o.render);
        // the empties by the time they show the member at (one set when it does not move) and how far off they are
        // (their level of detail): a set of instances each
        const groups = new Map<string, { t: number; lv: number; list: Obj3[] }>();
        for (const x of shown) {
          const t = info.moving ? instTime(x, coll, s.frame) : 0;
          const lv = m.lod?.length ? lodAt(m, dist(x)) : -1;
          const gk = `${t}|${lv}`;
          (groups.get(gk) ?? groups.set(gk, { t, lv, list: [] }).get(gk)!).list.push(x);
        }
        if (!groups.size) groups.set("0|-1", { t: 0, lv: -1, list: [] });
        [...groups.values()].sort((a, b) => a.t - b.t || a.lv - b.lv).forEach(({ t, lv, list }, slot) => {
          const k = info.moving ? `${cid}|${m.id}|#${slot}` : `${cid}|${m.id}|L${lv}`;
          live.add(k);
          const at = info.eval ? this.memberGeo(s, m, t, o.render, info.key) : null;
          // far off: fewer triangles (made once for each time and level)
          const ratio = lv >= 0 ? m.lod![lv].ratio : 1;
          const srcKey = `${m.id}|${m.rev}|${modsKey(m.mods)}|${m.smooth}|${o.render}`;
          const lite =
            ratio < 1
              ? this.lighter(at ? `${info.key}|${t}` : srcKey, ratio, m.smooth ?? 0, () => {
                  if (!at) return finalMesh(m, o.render, false, null, s) ?? m.mesh!;
                  const a = memberAt(s, m, t);
                  return posedMesh(a.o, o.render, a.s);
                })
              : null;
          const geo = lite ?? (at ? at.g : null);
          const baseKey = `${lite ? `lod${lv}` : at ? "posed" : srcKey}|${tinted ? "tint" : ""}`;
          let e = this.shared.get(k);
          if (!e || e.baseKey !== baseKey || (e.obj as THREE.InstancedMesh).instanceMatrix.count < list.length) {
            if (e) dropPart(e);
            const base = geo ?? sourceGeometry(m, o.render, s);
            const mat = new THREE.MeshPhysicalMaterial();
            const cap = Math.max(4, Math.ceil(list.length * 1.25));
            const obj = new THREE.InstancedMesh(base, mat, cap);
            // each copy's own colour
            if (tinted) obj.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
            obj.castShadow = obj.receiveShadow = true;
            obj.raycast = () => {};
            obj.frustumCulled = false;
            obj.userData.inst = m.id;
            obj.name = `${coll.name}_${m.name}_instances`;
            this.root.add(obj);
            e = { obj, key: "", baseKey, base, mat, count: 0, keep: !!geo };
            this.shared.set(k, e);
          } else if (geo && e.obj.geometry !== geo) e.obj.geometry = e.base = geo;
          if (m.mat) fillMat(e.mat, m.mat, o.onLoad), applyToon(e.mat, m.mat), applySss(e.mat, m.mat);
          const im = e.obj as THREE.InstancedMesh;
          const own = origin.clone().multiply(at ? at.place : objWorld(s, m));
          const mm = new THREE.Matrix4();
          const none = new THREE.Matrix4().makeScale(0, 0, 0);
          list.forEach((x, i) => {
            mm.multiplyMatrices(this.items.get(x.id)!.group.matrixWorld, own);
            if (im.instanceColor) im.setColorAt(i, tint.set(x.instTint ?? "#ffffff"));
            if (!this.picked.has(x.id)) return im.setMatrixAt(i, mm);
            // a selected empty's copy: by itself (the instance there drawn as nothing)
            im.setMatrixAt(i, none);
            const pk = `${k}|${x.id}`;
            livePicks.add(pk);
            let pm = this.picks.get(pk);
            if (!pm) {
              pm = new THREE.Mesh(e!.base, e!.mat);
              pm.matrixAutoUpdate = false;
              pm.castShadow = pm.receiveShadow = true;
              pm.raycast = () => {};
              pm.name = `${coll.name}_${m.name}_picked`;
              this.root.add(pm);
              this.picks.set(pk, pm);
            }
            pm.material = e!.mat;
            pm.geometry = e!.base!;
            pm.matrix.copy(mm);
            pm.matrixWorldNeedsUpdate = true;
          });
          im.count = list.length;
          im.instanceMatrix.needsUpdate = true;
          if (im.instanceColor) im.instanceColor.needsUpdate = true;
          im.visible = list.length > 0;
        });
      }
    }
    for (const [k, e] of this.shared)
      if (!live.has(k)) {
        dropPart(e);
        this.shared.delete(k);
      }
    for (const [k, pm] of this.picks)
      if (!livePicks.has(k)) {
        pm.removeFromParent();
        this.picks.delete(k);
      }
  }

  private make(ob: Obj3): Item {
    const group = new THREE.Group();
    group.userData.id = ob.id;
    const it: Item = { id: ob.id, kind: ob.kind, group };
    if (ob.kind === "mesh") {
      it.real = new THREE.MeshPhysicalMaterial();
      it.solid = new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0 });
      it.wire = new THREE.MeshBasicMaterial({ wireframe: true, color: 0x222222 });
      it.mesh = new THREE.Mesh(new THREE.BufferGeometry(), it.real);
      it.mesh.userData.id = ob.id;
      it.mesh.castShadow = it.mesh.receiveShadow = true;
      group.add(it.mesh);
    } else if (ob.kind === "armature") {
      it.bones = new Map();
    } else {
      // an invisible sphere to click on (rays still hit hidden objects; renderers and the path tracer skip them)
      it.proxy = new THREE.Mesh(proxyGeom, proxyMat);
      it.proxy.visible = false;
      it.proxy.userData.id = ob.id;
      group.add(it.proxy);
    }
    this.root.add(group);
    return it;
  }

  private drop(it: Item) {
    it.group.removeFromParent();
    it.mesh?.geometry.dispose();
    it.real?.dispose();
    it.solid?.dispose();
    it.wire?.dispose();
    it.catcher?.dispose();
    it.ghost?.dispose();
    it.helper?.geometry.dispose();
    it.lines?.geometry.dispose();
    (it.lines?.material as THREE.Material | undefined)?.dispose();
    it.paint?.dispose();
    for (const b of it.bones?.values() ?? []) b.mat.dispose(), b.line.dispose();
    for (const p of it.parts?.values() ?? []) dropPart(p);
    for (const p of it.insts?.values() ?? []) dropPart(p);
    it.fbox?.geometry.dispose();
    for (const p of it.cinst?.values() ?? []) dropPart(p);
    it.gpv?.dispose();
    it.vol?.geometry.dispose();
    it.volTex?.dispose();
    if (it.light && "dispose" in it.light) (it.light as THREE.Light).dispose();
  }

  private update(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    const g = it.group;
    if (ob.cons?.some((c) => c.on)) {
      // constrained: its world frame worked out from the rules, made relative to its parent
      const par = byId(s, ob.parent);
      const local = (par ? objWorld(s, par).invert() : new THREE.Matrix4()).multiply(objWorld(s, ob));
      local.decompose(g.position, g.quaternion, g.scale);
    } else {
      g.position.set(...ob.pos);
      g.rotation.set(ob.rot[0] * DEG, ob.rot[1] * DEG, ob.rot[2] * DEG, "XYZ");
      g.scale.set(...ob.scl);
    }
    g.visible = ob.visible && (o.render || collShown(s, ob, false));
    if (it.mesh) this.updateMesh(it, ob, o, s);
    if (it.mesh) this.updateParts(it, ob, s, o);
    if (it.mesh) this.updateInsts(it, ob, s, o);
    if (it.mesh) this.updateFluid(it, ob, s, o);
    if (ob.instOf || it.cinst) this.updateCollInst(it, ob, s, o);
    if (ob.gp) {
      it.gpv ??= new GPView();
      if (it.gpv.group.parent !== g) g.add(it.gpv.group);
      it.gpv.update(s, ob, { render: !!o.render, path: !!o.render && s.render.engine === "path" });
    } else if (it.gpv) {
      it.gpv.dispose();
      it.gpv = undefined;
    }
    if (it.bones) this.updateBones(it, ob, o, s);
    if (ob.kind === "light") this.updateLight(it, ob, o);
    if (ob.kind === "camera") this.updateCam(it, ob, s, o);
    if (!o.render && ((ob.kind !== "mesh" && ob.kind !== "armature") || ob.meta)) {
      const key = JSON.stringify([ob.light, ob.cam, ob.meta, o.aspect]);
      if (!it.helper) {
        it.helper = new THREE.LineSegments(helperGeom(ob, o.aspect ?? 16 / 9), new THREE.LineBasicMaterial({ color: HELPER }));
        it.helper.layers.set(1);
        g.add(it.helper);
        it.helperKey = key;
      } else if (it.helperKey !== key) {
        it.helper.geometry.dispose();
        it.helper.geometry = helperGeom(ob, o.aspect ?? 16 / 9);
        it.helperKey = key;
      }
    }
  }

  private updateMesh(it: Item, ob: Obj3, o: BuildOpts, s: Scene3) {
    const editing = o.editing === ob.id;
    const wt = o.weights?.id === ob.id ? o.weights : null;
    // bent by an armature (not while its vertices are edited or sculpted)
    const bend = ob.skin && !editing ? deformKey(s, ob) : "";
    const deps = ob.mods?.length && !editing ? modDeps(s, ob) : "";
    const shp = ob.shapes?.length && !editing ? ob.shapes.map((k) => (k.mute ? 0 : k.value)).join(",") : "";
    // cloth and soft bodies: the simulated frame (not while editing or painting weights)
    const cl = ob.cloth && !editing && !wt ? clothStamp(s, ob, s.frame) : "";
    // a liquid domain shows the liquid's surface instead of its box
    const liquid = ob.fluid?.role === "domain" && ob.fluid.type === "liquid" && !editing && !wt;
    const fl = liquid ? fluidStamp(s, ob, s.frame) : "";
    // level of detail: fewer triangles the further it is from the scene's camera (the viewer, in the viewport)
    const lod = ob.lod?.length && !editing && !wt && !liquid ? lodLevel(s, ob, o.render ? undefined : o.eye) : -1;
    const meta = (ob.meta ? metaStamp(s, ob) : "") + (ob.cache && !editing ? `c${s.frame}` : "");
    // a stand-in for a heavy mesh, in the viewport only
    const proxy = ob.proxy && !o.render && !editing && !wt && !liquid ? ob.proxy : null;
    const foamy = ob.mods?.some((x) => x.on && x.type === "ocean" && x.foam > 0) ? ob.mat?.color : "";
    const key = `${ob.rev}|${modsKey(ob.mods)}|${foamy}|${meta}|${ob.smooth}|${editing}|${o.render}|${bend}|${wt ? wt.bone : "-"}|${deps}|${shp}|${cl}|${fl}|${lod}|${lod >= 0 ? ob.lod![lod].ratio : ""}|${proxy ? `${proxy.kind}${proxy.ratio}` : ""}`;
    geom: if (it.geomKey !== key) {
      // shape keys first, then the bones, then the modifiers
      const shaped = shp ? mixShapes(ob) : null;
      const base = (cl ? clothAt(s, ob, s.frame) : null) ?? (bend ? deform(s, ob, shaped ?? ob.mesh!) : shaped);
      let m: MeshData | null;
      if (liquid) m = liquidAt(s, ob, s.frame) ?? { v: [], f: [] };
      else if (wt) m = base ?? ob.mesh!;
      else {
        // a heavy stack in the background: what is shown stays until it comes
        const off = o.background && !editing && ob.mods?.some((x) => x.on) && isHeavy(ob.id) && bgSafe(s, ob) ? bgMods(key, s, ob, base ?? null, o.onMesh) : undefined;
        if (off === null) break geom;
        if (off) m = off;
        else {
          const t0 = performance.now();
          m = finalMesh(ob, o.render, editing, base, s);
          if (o.background && !editing) noteTime(ob.id, performance.now() - t0);
        }
      }
      if (lod >= 0 && m && ob.lod![lod].ratio < 1) m = decimate(m, Math.max(0.01, ob.lod![lod].ratio));
      if (proxy && m) m = proxy.kind === "box" ? boxOf(m) : proxy.ratio < 1 ? decimate(m, Math.max(0.001, proxy.ratio)) : m;
      // node materials are baked over the UVs for path tracing: a mesh without them gets some
      if (o.render && ob.mat?.useNodes && m && !m.uv) {
        m = clone(m);
        smartProject(m);
      }
      const tr = triangulate(m ?? { v: [], f: [] }, liquid ? 180 : (ob.smooth ?? 0));
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
      geo.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
      geo.userData.face = tr.face;
      // a bent mesh with a node material keeps its rest shape for the pattern (same topology: only the points moved)
      if (base && ob.mat?.useNodes) {
        const rm = wt ? ob.mesh! : finalMesh(ob, o.render, editing, null, s);
        let rt = rm ? triangulate(rm, ob.smooth ?? 0) : null;
        if (rt && rt.pos.length === tr.pos.length) {
          geo.setAttribute("nvRest", new THREE.BufferAttribute(rt.pos, 3));
          geo.setAttribute("nvRestN", new THREE.BufferAttribute(rt.nrm, 3));
        }
        rt = null;
      }
      if (o.render && (ob.mat?.useNodes || ob.mat?.normalMap)) addTangents(geo);
      if (wt && m) {
        // weight colours per corner (the corners follow the polygons in the same order as triangulate)
        const w = wt.bone ? m.w?.[wt.bone] : undefined;
        const col = new Float32Array(tr.pos.length);
        let t = 0;
        for (const f of m.f)
          for (let k = 1; k + 1 < f.length; k++)
            for (const c of [0, k, k + 1]) {
              col.set(weightColor(w?.[f[c]] ?? 0), t);
              t += 3;
            }
        geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
      } else if (m?.foam && ob.mat) {
        // the ocean's foam: the material's colour turns white on the breaking crests (as vertex colours, so the path
        // tracer sees it too)
        const base = new THREE.Color(ob.mat.color);
        const col = new Float32Array(tr.pos.length);
        let t = 0;
        for (const f of m.f)
          for (let k = 1; k + 1 < f.length; k++)
            for (const c of [0, k, k + 1]) {
              const a = m.foam[f[c]] ?? 0;
              col[t++] = base.r + (1 - base.r) * a;
              col[t++] = base.g + (1 - base.g) * a;
              col[t++] = base.b + (1 - base.b) * a;
            }
        geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
        geo.userData.foam = true;
      }
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      it.mesh!.geometry.dispose();
      it.mesh!.geometry = geo;
      it.geomKey = key;
      // loose edges as lines (in edit mode the editor draws them)
      const le = !o.render && m?.e?.length ? m.e : null;
      if (le) {
        const p = new Float32Array(le.length * 6);
        le.forEach(([a, b], i) => {
          p.set(m!.v.slice(a * 3, a * 3 + 3), i * 6);
          p.set(m!.v.slice(b * 3, b * 3 + 3), i * 6 + 3);
        });
        const lg = new THREE.BufferGeometry();
        lg.setAttribute("position", new THREE.BufferAttribute(p, 3));
        lg.computeBoundingSphere();
        if (!it.lines) {
          it.lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x1a1a1a }));
          it.lines.userData.id = ob.id;
          it.group.add(it.lines);
        } else {
          it.lines.geometry.dispose();
          it.lines.geometry = lg;
        }
      } else if (it.lines) {
        it.lines.removeFromParent();
        it.lines.geometry.dispose();
        (it.lines.material as THREE.Material).dispose();
        it.lines = undefined;
      }
    }
    const md = ob.mat!;
    const r = it.real!;
    fillMat(r, md, o.onLoad);
    // foam colours carry the material's colour in them
    const foam = !!it.mesh!.geometry.userData.foam && !md.useNodes;
    if (foam) r.color.set(0xffffff);
    if (r.vertexColors !== foam) {
      r.vertexColors = foam;
      r.needsUpdate = true;
    }
    if (md.useNodes || r.userData.nv) {
      const bb = bounds(ob.mesh!);
      const box = bb ? new THREE.Box3(new THREE.Vector3(...bb.min), new THREE.Vector3(...bb.max)) : new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
      applyNodes(r, md, box, (src, lin) => texture(src, lin, o.onLoad), !!it.mesh!.geometry.attributes.nvRest);
    }
    applyToon(r, md);
    applySss(r, md);
    const sd = it.solid!;
    sd.color.set(md.color);
    sd.side = r.side;
    const check = o.checker && !o.render && o.shading !== "rendered" ? checkerTexture() : null;
    if (sd.map !== check) {
      sd.map = check;
      sd.needsUpdate = true;
    }
    if (check && !md.map && r.map !== check) {
      r.map = check;
      r.needsUpdate = true;
    }
    if (sd.map) sd.color.set(0xffffff);
    if (wt) it.paint ??= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    // a shadow catcher shows as itself while modelling, and as its shadows only in the lit views and the render
    const lit = o.render || o.shading === "rendered" || o.shading === "material";
    if (ob.catcher && lit) {
      it.catcher ??= new THREE.ShadowMaterial({ transparent: true });
      it.catcher.opacity = Math.max(0, Math.min(1, md.opacity ?? 1)) * 0.85;
    }
    it.mesh!.userData.catcher = !!ob.catcher && lit;
    // seen only by its shadows (in the render): drawn into neither the picture nor the depth
    const ghost = !!ob.castOnly && !!o.render;
    if (ghost) it.ghost ??= new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
    it.mesh!.userData.castOnly = ghost;
    it.mesh!.castShadow = !ob.noCast;
    const mat = ghost ? it.ghost! : wt ? it.paint! : o.shading === "wire" || (ob.wire && !o.render) ? it.wire! : ob.catcher && lit ? it.catcher! : o.shading === "solid" ? sd : r;
    if (it.lines) {
      it.lines.visible = !editing;
      (it.lines.material as THREE.LineBasicMaterial).color.set(ob.lattice ? 0x6a3fb0 : ob.path ? 0x1f6f8b : 0x1a1a1a);
    }
    if (it.mesh!.material !== mat) it.mesh!.material = mat;
    // the edited mesh lets its edges and vertices show in front of it
    for (const m of [r, sd]) {
      m.polygonOffset = editing;
      m.polygonOffsetFactor = editing ? 1 : 0;
      m.polygonOffsetUnits = editing ? 1 : 0;
    }
  }

  /** An empty that shows a collection: each of its meshes where it stands relative to the collection's origin. */
  private updateCollInst(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    if (ob.instOf && (!o.render || o.instanced)) {
      // drawn with the other empties showing it, as instances (after every object is placed)
      (this.using.get(ob.instOf) ?? this.using.set(ob.instOf, []).get(ob.instOf)!).push(ob);
      for (const p of it.cinst?.values() ?? []) dropPart(p);
      it.cinst = undefined;
      return;
    }
    const map = (it.cinst ??= new Map());
    const coll = ob.instOf ? s.colls?.find((c) => c.id === ob.instOf) : undefined;
    const members = coll ? instanceMembers(s, coll.id) : [];
    const origin = new THREE.Matrix4().makeTranslation(-(coll?.origin?.[0] ?? 0), -(coll?.origin?.[1] ?? 0), -(coll?.origin?.[2] ?? 0));
    const live = new Set<string>();
    const eye = eyeOf(s, o);
    const d = eye ? eye.distanceTo(new THREE.Vector3().setFromMatrixPosition(it.group.matrixWorld)) : 0;
    for (const m of members) {
      live.add(m.id);
      const info = this.member(s, m, o.render);
      const t = info.moving && coll ? instTime(ob, coll, s.frame) : 0;
      const at = info.eval ? this.memberGeo(s, m, t, o.render, info.key) : null;
      const lv = m.lod?.length ? lodAt(m, d) : -1;
      const ratio = lv >= 0 ? m.lod![lv].ratio : 1;
      const srcKey = `${m.id}|${m.rev}|${modsKey(m.mods)}|${m.smooth}|${o.render}`;
      const lite =
        ratio < 1
          ? this.lighter(at ? `${info.key}|${t}` : srcKey, ratio, m.smooth ?? 0, () => {
              if (!at) return finalMesh(m, o.render, false, null, s) ?? m.mesh!;
              const a = memberAt(s, m, t);
              return posedMesh(a.o, o.render, a.s);
            })
          : null;
      const geo = lite ?? (at ? at.g : null);
      const baseKey = lite ? `lod${lv}` : at ? "posed" : srcKey;
      let e = map.get(m.id);
      if (e && geo && e.baseKey === baseKey && e.obj.geometry !== geo) e.obj.geometry = e.base = geo;
      if (!e || e.baseKey !== baseKey) {
        if (e) dropPart(e);
        const base = geo ?? sourceGeometry(m, o.render, s);
        const mat = new THREE.MeshPhysicalMaterial();
        const obj = new THREE.Mesh(base, mat);
        obj.castShadow = obj.receiveShadow = true;
        obj.raycast = () => {};
        obj.matrixAutoUpdate = false;
        obj.name = `${ob.name}_${m.name}`;
        it.group.add(obj);
        e = { obj, key: "", baseKey, base, mat, keep: !!geo };
        map.set(m.id, e);
      }
      if (m.mat) fillMat(e.mat, m.mat, o.onLoad), applyToon(e.mat, m.mat), applySss(e.mat, m.mat);
      // this copy's own colour
      if (ob.instTint) (e.mat as THREE.MeshPhysicalMaterial).color.multiply(new THREE.Color(ob.instTint));
      e.obj.matrix.copy(origin).multiply(at ? at.place : objWorld(s, m));
      e.obj.matrixWorldNeedsUpdate = true;
      e.obj.visible = true;
    }
    for (const [id, e] of map)
      if (!live.has(id)) {
        e.base = undefined;
        dropPart(e);
        map.delete(id);
      }
  }

  /** A fluid domain: its box as an outline while working, a smoke domain's volume (the liquid is its mesh). */
  private updateFluid(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    const dom = ob.fluid?.role === "domain" ? ob.fluid : null;
    if (!dom && !it.fbox && !it.vol) return;
    const editing = o.editing === ob.id;
    if (!dom || o.render || editing) {
      if (it.fbox) it.fbox.visible = false;
    } else {
      const b = bounds(ob.mesh!);
      const bk = JSON.stringify(b);
      if (!it.fbox || it.fbox.userData.key !== bk) {
        it.fbox?.geometry.dispose();
        const g = new THREE.EdgesGeometry(new THREE.BoxGeometry(b!.max[0] - b!.min[0], b!.max[1] - b!.min[1], b!.max[2] - b!.min[2]).translate((b!.max[0] + b!.min[0]) / 2, (b!.max[1] + b!.min[1]) / 2, (b!.max[2] + b!.min[2]) / 2));
        if (!it.fbox) {
          it.fbox = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: dom.type === "smoke" ? 0x5a6a7a : 0x2f6fa8 }));
          it.fbox.layers.set(1);
          it.fbox.raycast = () => {};
          it.group.add(it.fbox);
        } else it.fbox.geometry = g;
        it.fbox.userData.key = bk;
      }
      it.fbox.visible = true;
    }
    // smoke: the volume (the box itself is not drawn)
    const smoke = dom?.type === "smoke" && !editing;
    if (smoke) {
      it.mesh!.visible = false;
      const fr = smokeAt(s, ob, s.frame);
      if (fr) {
        if (!it.vol) {
          it.vol = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), volumeMaterial());
          it.vol.raycast = () => {};
          it.vol.userData.volume = true;
          it.vol.renderOrder = 10;
          followLight(it.vol);
          it.group.add(it.vol);
        }
        const key = fluidStamp(s, ob, s.frame);
        if (it.volKey !== key) {
          it.volKey = key;
          it.volTex = volumeTexture(fr, it.volTex);
          it.vol.userData.flame = flameOf(fr);
        }
        // the flames light what is around them (in the rendered view and the render)
        const fl = it.vol.userData.flame as { at: THREE.Vector3; amount: number } | undefined;
        const glow = (dom.glow ?? 1) * (fl?.amount ?? 0);
        if (glow > 1e-4 && (o.render || o.shading === "rendered")) {
          if (!it.fire) {
            it.fire = new THREE.PointLight(0xff8a3a, 0, 0, 2);
            it.fire.userData.fire = true;
            it.group.add(it.fire);
          }
          it.fire.position.copy(fl!.at);
          it.fire.intensity = glow;
          it.fire.visible = ob.visible;
        } else if (it.fire) it.fire.visible = false;
        const m = it.vol.material as THREE.ShaderMaterial;
        m.uniforms.uTex.value = it.volTex;
        m.uniforms.uThick.value = dom.thick;
        (m.uniforms.uColor.value as THREE.Color).set(dom.color);
        it.vol.position.set((fr.min[0] + fr.max[0]) / 2, (fr.min[1] + fr.max[1]) / 2, (fr.min[2] + fr.max[2]) / 2);
        it.vol.scale.set(fr.max[0] - fr.min[0], fr.max[1] - fr.min[1], fr.max[2] - fr.min[2]);
        it.vol.visible = ob.visible;
      }
    } else if (it.vol) {
      it.vol.removeFromParent();
      it.vol.geometry.dispose();
      (it.vol.material as THREE.Material).dispose();
      it.volTex?.dispose();
      it.vol = it.volTex = undefined;
      it.volKey = undefined;
      it.fire?.removeFromParent();
      it.fire?.dispose();
      it.fire = undefined;
      if (!editing) it.mesh!.visible = true;
    }
  }

  /** The copies made by generator modifiers (scatter, on vertices, along a path), drawn with their source's material. */
  private updateInsts(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    const has = (ob.mods ?? []).some((m) => m.on && isGen(m));
    if (!has && !it.insts?.size) return;
    const map = (it.insts ??= new Map());
    const editing = o.editing === ob.id;
    const groups = has && !editing ? instancesOf(s, ob, o.render) : [];
    const live = new Set<string>();
    for (const g of groups) {
      if (!g.n) continue;
      live.add(g.src.id);
      let e = map.get(g.src.id);
      const baseKey = `${g.src.id}|${g.src.rev}|${modsKey(g.src.mods)}|${g.src.smooth}|${o.render}`;
      const merged = o.render && !o.instanced;
      const mode = merged ? "merged" : "inst";
      if (!e || e.baseKey !== baseKey || (mode === "inst" ? !(e.obj as THREE.InstancedMesh).isInstancedMesh || (e.obj as THREE.InstancedMesh).instanceMatrix.count < g.n : (e.obj as THREE.InstancedMesh).isInstancedMesh)) {
        if (e) dropPart(e);
        const base = sourceGeometry(g.src, o.render, s);
        const mat = new THREE.MeshPhysicalMaterial();
        const obj = merged ? new THREE.Mesh(new THREE.BufferGeometry(), mat) : new THREE.InstancedMesh(base, mat, Math.max(16, Math.ceil(g.n * 1.25)));
        obj.castShadow = obj.receiveShadow = true;
        obj.raycast = () => {};
        obj.frustumCulled = false;
        obj.userData.inst = g.src.id;
        obj.name = `${ob.name}_${g.src.name}_copies`;
        it.group.add(obj);
        e = { obj, key: "", baseKey, base, mat };
        map.set(g.src.id, e);
      }
      if (g.src.mat) fillMat(e.mat, g.src.mat, o.onLoad), applyToon(e.mat, g.src.mat), applySss(e.mat, g.src.mat);
      const key = `${mode}|${(groups as { key?: string }).key ?? ""}`;
      if (e.key !== key) {
        e.key = key;
        if (merged) {
          e.obj.geometry.dispose();
          e.obj.geometry = mergeCopies(e.base!, g);
        } else {
          const im = e.obj as THREE.InstancedMesh;
          (im.instanceMatrix.array as Float32Array).set(g.m);
          im.count = g.n;
          im.instanceMatrix.needsUpdate = true;
        }
      }
      e.obj.visible = ob.visible;
    }
    for (const [id, e] of map)
      if (!live.has(id)) {
        dropPart(e);
        map.delete(id);
      }
    if (hidesHost(ob) && !editing) it.mesh!.visible = false;
    else if (!ob.parts?.some((p) => p.on && p.count && !p.showEmitter)) it.mesh!.visible = true;
  }

  private updateParts(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    if (!ob.parts?.length && !it.parts?.size) return;
    const map = (it.parts ??= new Map());
    const live = new Set<string>();
    let hide = false;
    for (const ps of ob.parts ?? []) {
      if (!ps.on || !ps.count) continue;
      live.add(ps.id);
      if (!ps.showEmitter) hide = true;
      let e = map.get(ps.id);
      if (ps.kind === "hair") {
        // the world's down in the emitter's space, for the strands' droop
        const down = new THREE.Vector3(0, -1, 0).transformDirection(worldAt(s, ob, s.frame).invert());
        // moving strands: drawn again each frame from the simulation
        const dyn = ps.dyn?.on ? hairAt(s, ob, ps, s.frame) : null;
        const key = `hair|${JSON.stringify(ps)}|${ob.rev}|${modsKey(ob.mods)}|${dyn ? `f${s.frame}|${worldAt(s, ob, s.frame).elements.map((x) => x.toFixed(4))}` : down.toArray().map((x) => x.toFixed(3))}`;
        if (!e || e.key !== key) {
          if (e) dropPart(e);
          const mat = new THREE.MeshPhysicalMaterial({ roughness: 0.45, sheen: 0.6, sheenRoughness: 0.4 });
          const mesh = new THREE.Mesh(dyn ? strandTubes(dyn, ps.thick) : hairGeometry(ob, ps, down, s), mat);
          mesh.castShadow = mesh.receiveShadow = true;
          mesh.raycast = () => {};
          it.group.add(mesh);
          e = { obj: mesh, key, baseKey: "", mat };
          map.set(ps.id, e);
        }
        e.mat.color.set(ps.color);
        e.mat.sheenColor.set(ps.color);
        continue;
      }
      const inst = ps.look === "object" ? byId(s, ps.inst) : undefined;
      const baseKey = `${ps.look}|${o.render}|${inst ? `${inst.id}|${inst.rev}|${modsKey(inst.mods)}|${inst.smooth}` : ""}`;
      const fr = particlesAt(s, ob, ps, s.frame);
      const merged = o.render && !o.instanced;
      const mode = merged ? "merged" : "inst";
      if (!e || e.baseKey !== baseKey || e.key !== `${mode}|${ps.count}`) {
        if (e) dropPart(e);
        const base = partBase(ps, inst, o.render, s);
        const mat = new THREE.MeshPhysicalMaterial();
        const obj = merged ? new THREE.Mesh(new THREE.BufferGeometry(), mat) : new THREE.InstancedMesh(base, mat, Math.max(1, Math.round(ps.count)));
        obj.castShadow = obj.receiveShadow = true;
        obj.raycast = () => {};
        obj.frustumCulled = false;
        this.root.add(obj);
        e = { obj, key: `${mode}|${ps.count}`, baseKey, base, mat };
        map.set(ps.id, e);
      }
      fillMat(e.mat, (inst?.mat ?? ob.mat)!, o.onLoad);
      applyToon(e.mat, (inst?.mat ?? ob.mat)!);
      applySss(e.mat, (inst?.mat ?? ob.mat)!);
      if (merged) {
        e.obj.geometry.dispose();
        e.obj.geometry = mergeInstances(e.base!, fr);
      } else {
        const im = e.obj as THREE.InstancedMesh;
        const m = new THREE.Matrix4(),
          p = new THREE.Vector3(),
          q = new THREE.Quaternion(),
          sc = new THREE.Vector3();
        const n = Math.min(fr.n, im.instanceMatrix.count);
        for (let i = 0; i < n; i++) {
          p.fromArray(fr.pos, i * 3);
          q.fromArray(fr.quat, i * 4);
          sc.setScalar(fr.size[i]);
          im.setMatrixAt(i, m.compose(p, q, sc));
        }
        im.count = n;
        im.instanceMatrix.needsUpdate = true;
      }
      e.obj.visible = ob.visible;
    }
    for (const [id, e] of map)
      if (!live.has(id)) {
        dropPart(e);
        map.delete(id);
      }
    it.mesh!.visible = !hide || o.editing === ob.id;
  }

  private updateBones(it: Item, ob: Obj3, o: BuildOpts, s: Scene3) {
    const map = it.bones!;
    const a = ob.arm!;
    if (o.render) {
      for (const b of map.values()) b.solid.visible = b.wire.visible = false;
      return;
    }
    const look = o.bones?.arm === ob.id ? o.bones : null;
    const mats = poseMatrices(ob, look?.mode === "edit", s);
    const live = new Set<string>();
    for (const b of a.bones) {
      live.add(b.id);
      let v = map.get(b.id);
      if (!v) {
        const mat = new THREE.MeshBasicMaterial({ color: 0x9a9a9a, transparent: true, opacity: 0.9 });
        const line = new THREE.LineBasicMaterial({ color: 0x111111 });
        const solid = new THREE.Mesh(BONE_SOLID, mat);
        const wire = new THREE.LineSegments(BONE_EDGES, line);
        const proxy = new THREE.Mesh(BONE_SOLID, proxyMat);
        solid.layers.set(1);
        wire.layers.set(1);
        proxy.visible = false;
        proxy.userData.id = ob.id;
        proxy.userData.bone = b.id;
        for (const x of [solid, wire, proxy]) (x.matrixAutoUpdate = false), it.group.add(x);
        v = { solid, wire, proxy, mat, line };
        map.set(b.id, v);
      }
      const L = Math.max(1e-4, boneLen(b));
      const m = mats.get(b.id)!.clone().multiply(new THREE.Matrix4().makeScale(L, L, L));
      for (const x of [v.solid, v.wire, v.proxy]) x.matrix.copy(m), (x.matrixWorldNeedsUpdate = true);
      v.solid.visible = v.wire.visible = true;
      // colours: selected bones lit, the active one brighter
      let on = false,
        act = false;
      if (look?.mode === "pose") {
        on = look.sel.has(b.id);
        act = look.active === b.id;
      } else if (look?.mode === "edit") {
        on = look.sel.has(`${b.id}:t`) && (look.sel.has(`${b.id}:h`) || (b.connect && !!b.parent && look.sel.has(`${b.parent}:t`)));
        act = on && look.active === b.id;
      }
      v.mat.color.set(look?.mode === "pose" ? (act ? 0x8fd0ff : on ? 0x4aa3e8 : 0x7f8c99) : act ? 0xffd27a : on ? 0xf59a2e : 0x9a9a9a);
      v.line.color.set(on ? (look?.mode === "pose" ? 0x1d5e94 : 0x7a4a10) : 0x111111);
      for (const mm of [v.mat, v.line]) {
        mm.depthTest = !a.inFront;
        mm.depthWrite = !a.inFront;
      }
      v.solid.renderOrder = v.wire.renderOrder = a.inFront ? 10 : 0;
      // bones drawn over everything are picked before the surfaces in front of them
      v.proxy.userData.front = a.inFront;
    }
    for (const [id, v] of map)
      if (!live.has(id)) {
        for (const x of [v.solid, v.wire, v.proxy]) x.removeFromParent();
        v.mat.dispose();
        v.line.dispose();
        map.delete(id);
      }
  }

  private updateLight(it: Item, ob: Obj3, o: BuildOpts) {
    const l = ob.light!;
    const want = l.type === "sun" ? "DirectionalLight" : l.type === "spot" ? "SpotLight" : l.type === "area" ? "RectAreaLight" : "PointLight";
    if (!it.light || it.light.type !== want) {
      if (it.light) {
        it.light.removeFromParent();
        it.light.dispose();
      }
      let light: THREE.Light;
      if (l.type === "sun") light = new THREE.DirectionalLight();
      else if (l.type === "spot") light = new THREE.SpotLight();
      else if (l.type === "area") light = new THREE.RectAreaLight();
      else light = new THREE.PointLight();
      if (light instanceof THREE.DirectionalLight || light instanceof THREE.SpotLight) {
        // they shine down the object's -Z
        light.target.position.set(0, 0, -1);
        it.group.add(light.target);
      }
      if (light.shadow) {
        light.shadow.mapSize.set(2048, 2048);
        light.shadow.bias = -0.0004;
        light.shadow.normalBias = 0.02;
        if (light instanceof THREE.DirectionalLight) {
          const c = light.shadow.camera;
          c.left = c.bottom = -15;
          c.right = c.top = 15;
          c.near = 0.1;
          c.far = 200;
        }
      }
      it.light = light;
      it.group.add(light);
    }
    const light = it.light;
    light.color.set(l.color);
    light.intensity = l.power;
    light.castShadow = l.shadow && !(light instanceof THREE.RectAreaLight);
    if (light.shadow) light.shadow.radius = 1 + l.size * 20;
    if (light instanceof THREE.SpotLight) {
      light.angle = Math.min(89.5, l.angle / 2) * DEG;
      light.penumbra = l.blend;
      light.decay = 2;
    }
    if (light instanceof THREE.PointLight) light.decay = 2;
    if (light instanceof THREE.RectAreaLight) {
      light.width = light.height = l.size;
    }
    void o;
  }

  private updateCam(it: Item, ob: Obj3, s: Scene3, o: BuildOpts) {
    const c = ob.cam!;
    const aspect = o.aspect ?? s.render.w / s.render.h;
    if (!it.cam || (it.cam instanceof THREE.OrthographicCamera) !== c.ortho) {
      it.cam?.removeFromParent();
      it.cam = c.ortho ? new THREE.OrthographicCamera() : new THREE.PerspectiveCamera();
      it.group.add(it.cam);
    }
    const cam = it.cam;
    cam.near = c.near;
    cam.far = c.far;
    if (cam instanceof THREE.PerspectiveCamera) {
      cam.fov = c.fov;
      cam.aspect = aspect;
    } else {
      const hh = c.orthoSize / 2;
      cam.top = hh;
      cam.bottom = -hh;
      cam.left = -hh * aspect;
      cam.right = hh * aspect;
    }
    cam.updateProjectionMatrix();
  }

  /** The scene camera object as three.js camera (for rendering through it). */
  camera(id: string | null): THREE.PerspectiveCamera | THREE.OrthographicCamera | null {
    return (id && this.items.get(id)?.cam) || null;
  }

  /** Applies the world (background and its light) to the scene. */
  /** the path tracer's fog: a box of volume around everything */
  private fogBox: THREE.Mesh | null = null;

  /** Hides the fog volume (for passes); the returned function shows it again. */
  /** The smoke volumes being drawn (the path tracer cannot trace them: they are drawn over its picture). */
  smokeVolumes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const it of this.items.values()) if (it.vol?.visible && it.group.visible) out.push(it.vol);
    return out;
  }

  /** Hides the smoke volumes; returns what puts them back. */
  hideSmoke(): () => void {
    const v = this.smokeVolumes();
    v.forEach((m) => (m.visible = false));
    return () => v.forEach((m) => (m.visible = true));
  }

  hideVolumes(): () => void {
    const b = this.fogBox;
    const was = b?.visible ?? false;
    if (b) b.visible = false;
    return () => b && (b.visible = was);
  }

  applyWorld(s: Scene3, o: { transparent: boolean; shading: Shading; studio?: THREE.Texture | null; viewBg?: THREE.Color; onLoad?: () => void; volume?: boolean }) {
    const sc = this.scene;
    const w = s.world;
    // fog: distance fog in the material view and the fast render, a scattering volume in path tracing
    const fog = w.fog?.on && w.fog.density > 0 ? w.fog : null;
    const lit = o.shading === "rendered" || o.shading === "material";
    if (fog && lit && !(o.volume && o.shading === "rendered")) {
      if (!(sc.fog instanceof THREE.FogExp2)) sc.fog = new THREE.FogExp2(fog.color, fog.density);
      sc.fog.color.set(fog.color);
      (sc.fog as THREE.FogExp2).density = fog.density;
    } else sc.fog = null;
    if (fog && o.volume && o.shading === "rendered") {
      if (!this.fogBox) {
        this.fogBox = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new FogVolumeMaterial());
        this.fogBox.userData.fog = true;
        sc.add(this.fogBox);
      }
      const fm = this.fogBox.material as FogVolumeMaterial & { density: number };
      fm.color.set(fog.color);
      fm.density = fog.density;
      // around everything there is (and well beyond it)
      const box = new THREE.Box3();
      for (const it of this.items.values()) if (it.mesh) box.expandByObject(it.mesh);
      const c = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
      const size = Math.max(40, (box.isEmpty() ? 0 : box.getSize(new THREE.Vector3()).length()) * 3);
      this.fogBox.position.copy(c);
      this.fogBox.scale.setScalar(size);
      this.fogBox.visible = true;
    } else if (this.fogBox) {
      this.fogBox.removeFromParent();
      this.fogBox.geometry.dispose();
      (this.fogBox.material as THREE.Material).dispose();
      this.fogBox = null;
    }
    if (o.shading === "rendered" || !o.studio) {
      const env = worldEnv(w, o.onLoad);
      sc.environment = env;
      sc.environmentIntensity = w.strength;
      const rot = (w.hdriRot ?? 0) * DEG;
      sc.environmentRotation.set(0, rot, 0);
      sc.backgroundRotation.set(0, rot, 0);
      sc.background = o.transparent ? null : w.hdri && w.showBg ? env : new THREE.Color(w.color);
      sc.backgroundIntensity = w.strength;
    } else {
      sc.environment = o.studio;
      sc.environmentIntensity = 1;
      sc.environmentRotation.set(0, 0, 0);
      sc.background = o.viewBg ?? new THREE.Color(0x3a3a3a);
      sc.backgroundIntensity = 1;
    }
    // scene lights only light the scene in the material and rendered views (the solid view has its own studio light)
    for (const it of this.items.values()) if (it.light) it.light.visible = o.shading === "rendered" || o.shading === "material";
  }
}
