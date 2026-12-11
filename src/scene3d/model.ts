// The 3D tab's scene: plain data (saved as .nv3d, undone by snapshot). The viewport (view.ts) builds three.js objects
// from it. Y is up, units are metres, rotations are degrees (X, then Y, then Z).
import { Object3D, PerspectiveCamera } from "three";
import { evalTrack, type Key, type Track } from "./anim";
import { applyDrivers, applyNla } from "./nla";
import type { NodeGraph } from "./nodes";
import type { GPData } from "./gpencil";
import type { FastFx, ProbeData } from "./fastfx";
import { arrayCopies, cone, cube, cylinder, grid, icoSphere, mirror, plane, solidify, subdivide, torus, uvSphere, type MeshData, type V3 } from "./mesh";
import { runMod } from "./mods";
import type { OceanMod } from "./ocean";
import { multiresLevel } from "./multires";
import { metaMesh, type MetaData } from "./meta";
import { cacheAt, type VertexCache } from "./vcache";

export type ObjKind = "mesh" | "light" | "camera" | "empty" | "armature";
export type LightType = "point" | "sun" | "spot" | "area";

export interface MatData {
  color: string;
  metal: number;
  rough: number;
  emissive: string;
  emit: number;
  opacity: number;
  /** glass-like see-through (0…1) */
  transmission: number;
  ior: number;
  clearcoat: number;
  sheen: number;
  /** pictures as data URLs (or app file URLs) */
  map?: string;
  normalMap?: string;
  roughMap?: string;
  /** metalness (blue channel, linear) */
  metalMap?: string;
  /** painted height (grey, 0.5 flat): turned into `normalMap` (over `normalBase`, the normal map it had before) */
  heightMap?: string;
  normalBase?: string;
  /** how strong the painted height shows */
  bump?: number;
  /** the colour picture glows on its own (a screen): it lights itself instead of taking the light */
  emitMap?: boolean;
  /** a picture of the glow (baked from nodes): emission colour × this */
  emitPic?: string;
  /** baked ambient occlusion (grey; exported with the other maps, and laid into the colour as a layer) */
  aoPic?: string;
  /** painting layers (each channel's map is made from its layers when it has any) */
  layers?: TexLayer[];
  /** the layer painted on */
  layer?: string;
  /** the texture's repeat */
  tile?: number;
  doubleSided?: boolean;
  wire?: boolean;
  /** a node graph that makes the surface (when `useNodes`) */
  nodes?: NodeGraph;
  useNodes?: boolean;
  /** cel shading: the light falls in `bands` flat steps (edges `soft` 0…1), the darkest step at `shade` of full light */
  toon?: { on: boolean; bands: number; soft: number; shade: number };
  /** outlined in the render when the render's lines go by material (in `lineColor`, or the render's line colour) */
  line?: boolean;
  lineColor?: string;
  /** a hole in the picture: where it is seen the render is see-through (it still hides what is behind it) */
  holdout?: boolean;
  /** the material's name (its Cryptomatte matte; unnamed materials go by how they look) */
  name?: string;
  /** subsurface scattering 0…1 (sss.ts): light comes out of the surface further on, in `sssColor`, over `sssRadius` m */
  sss?: number;
  sssColor?: string;
  sssRadius?: number;
  /** the material's values for the render's AOV passes (a colour per pass name) */
  aov?: Record<string, string>;
}

/** What a texture layer paints: the colour, roughness, metalness or height. */
export type TexChannel = "color" | "rough" | "metal" | "height";
export type LayerBlend = "source-over" | "multiply" | "screen" | "overlay" | "lighter" | "darken" | "lighten" | "soft-light";

export interface TexLayer {
  id: string;
  name: string;
  ch: TexChannel;
  /** the layer's picture (PNG data URL, see-through where nothing is painted); none yet: empty */
  src?: string;
  opacity: number;
  blend: LayerBlend;
  show: boolean;
}

export interface LightData {
  type: LightType;
  color: string;
  power: number;
  /** spot cone, degrees */
  angle: number;
  /** spot edge softness 0…1 */
  blend: number;
  /** area light size (and soft shadow radius for the others) */
  size: number;
  shadow: boolean;
  /** light linking: it lights only these objects ("only"), or all but them ("except"); ids, or "coll:<id>" */
  link?: { mode: "only" | "except"; ids: string[] };
  /** its light group: a picture of this group's light alone goes to the compositor */
  group?: string;
}

export interface CamData {
  fov: number;
  near: number;
  far: number;
  ortho: boolean;
  orthoSize: number;
  /** depth of field in the path-traced render: 0 = off */
  fstop: number;
  focus: number;
}

export type Modifier =
  | { type: "subsurf"; levels: number; render: number; on: boolean }
  | { type: "mirror"; axis: 0 | 1 | 2; on: boolean }
  | { type: "array"; count: number; offset: V3; on: boolean }
  | { type: "solidify"; thick: number; on: boolean }
  /** cuts, joins or intersects with another mesh object */
  | { type: "boolean"; op: "diff" | "union" | "inter"; target: string | null; on: boolean }
  /** pulls the vertices onto another mesh's surface (the nearest point, or along their normals) */
  | { type: "shrinkwrap"; target: string | null; mode: "nearest" | "project"; offset: number; on: boolean }
  /** fewer polygons, keeping the shape (the share of triangles that stay) */
  | { type: "decimate"; ratio: number; on: boolean }
  /** a new even surface of quads (voxel size in object units, relax steps) */
  | { type: "remesh"; size: number; smooth: number; on: boolean; mode?: "voxel" | "quad"; faces?: number }
  /** moves the vertices by a texture's brightness (noise, a picture by the UVs, or the material's nodes) */
  | { type: "displace"; tex: "noise" | "image" | "nodes"; image?: string; strength: number; mid: number; scale: number; detail: number; seed: number; dir: "normal" | "x" | "y" | "z"; on: boolean }
  /** bends the mesh by a lattice object's points */
  | { type: "lattice"; target: string | null; strength: number; on: boolean }
  /** bends the mesh along a path object (its local axis runs along the path) */
  | { type: "curve"; target: string | null; axis: 0 | 1 | 2; offset: number; on: boolean }
  /** generators (geometry nodes): copies of another object (or of a collection's, "coll:<id>") strewn over the surface */
  | { type: "scatter"; target: string | null; count: number; seed: number; spacing: number; slope: number; scale: [number, number]; spin: number; tilt: number; align: boolean; keep: boolean; on: boolean }
  /** a copy on each vertex */
  | { type: "onVerts"; target: string | null; seed: number; scale: [number, number]; spin: number; align: boolean; keep: boolean; on: boolean }
  /** copies along this object's path: `count` of them, or one every `spacing` */
  | { type: "pathArray"; target: string | null; count: number; spacing: number; axis: 0 | 1 | 2; align: boolean; scale: number; on: boolean }
  | OceanMod
  /** levels of subdivision with sculpted detail on each (multires.ts); `base`: the plain mesh while a level is sculpted */
  | { type: "multires"; levels: number; sculpt: number; render: number; disp?: (number[] | null)[]; base?: MeshData; on: boolean }
  /** chamfers the edges bent more than `angle` degrees (0: all) */
  | { type: "bevel"; width: number; angle: number; on: boolean }
  /** sweeps the edges round the object's axis, rising `height` over the sweep */
  | { type: "screw"; axis: 0 | 1 | 2; angle: number; steps: number; height: number; on: boolean }
  /** a smooth hull round the edges; `detail`: cells across the radius */
  | { type: "skin"; radius: number; detail: number; on: boolean }
  | { type: "wireframe"; thick: number; on: boolean }
  | { type: "weld"; dist: number; on: boolean }
  | { type: "smooth"; factor: number; repeat: number; on: boolean }
  /** vertices pulled along by another object since it was assigned (`inv`: the target's place then, inverted) */
  | { type: "hook"; target: string | null; strength: number; radius: number; group?: string; inv?: number[]; on: boolean }
  | { type: "wave"; height: number; width: number; speed: number; radial: boolean; on: boolean }
  | { type: "cast"; shape: "sphere" | "cylinder" | "cube"; factor: number; on: boolean };

/** Axes a constraint can aim along. */
export type AimAxis = "x" | "y" | "z" | "-x" | "-y" | "-z";

/** An object's constraint (applied in order after its parents and its own transform). `mix` is its influence 0…1. */
export type Con =
  | { id: string; type: "track"; target: string | null; sub?: string | null; axis: AimAxis; mix: number; on: boolean }
  | { id: string; type: "copyLoc"; target: string | null; sub?: string | null; axes: [boolean, boolean, boolean]; mix: number; on: boolean }
  | { id: string; type: "copyRot"; target: string | null; sub?: string | null; mix: number; on: boolean }
  | { id: string; type: "copyScale"; target: string | null; sub?: string | null; mix: number; on: boolean }
  /** moves with the target as if it were the parent (`inv`: the target's frame when it was set, inverted) */
  | { id: string; type: "childOf"; target: string | null; sub?: string | null; inv: number[]; mix: number; on: boolean }
  /** along a path object: `offset` 0…1 from its start, turned along it when `follow` */
  | { id: string; type: "follow"; target: string | null; sub?: null; offset: number; follow: boolean; axis: AimAxis; mix: number; on: boolean };

/** A pose bone's constraint: an IK chain (`chain` bones up, 0: to the top), aiming, copying a rotation. */
export type BoneCon =
  | { id: string; type: "ik"; target: string | null; sub?: string | null; chain: number; pole?: string | null; poleSub?: string | null; poleAngle: number; mix: number; on: boolean }
  | { id: string; type: "track"; target: string | null; sub?: string | null; mix: number; on: boolean }
  | { id: string; type: "copyRot"; target: string | null; sub?: string | null; mix: number; on: boolean };

/** A shape key of a mesh (its offsets live in the mesh's `sk`). */
export interface ShapeKey {
  id: string;
  name: string;
  value: number;
  min: number;
  max: number;
  mute?: boolean;
}

/** A bone of an armature, in the armature's own space at rest. Its Y axis runs from head to tail. */
export interface Bone {
  id: string;
  name: string;
  parent: string | null;
  head: V3;
  tail: V3;
  /** turn around its own axis, degrees */
  roll: number;
  /** its head sits on the parent's tail (and moves with it) */
  connect: boolean;
  /** moves the mesh (helper bones can be switched off) */
  deform: boolean;
}

/** A bone's pose: a move, turn (degrees, XYZ) and scale in its own rest frame. */
export interface PoseBone {
  pos: V3;
  rot: V3;
  scl: V3;
}

export interface ArmData {
  bones: Bone[];
  /** bones drawn over the meshes */
  inFront: boolean;
}

/** A text object's settings (the mesh is made from them until the object is edited as a mesh). */
export interface TextData {
  s: string;
  font: string;
  /** the face of the family ("Regular", "Bold Italic"...) */
  style?: string;
  size: number;
  depth: number;
  bevel: number;
  /** curve detail */
  res: number;
  align: "left" | "center" | "right";
  spacing: number;
  line: number;
}

/** A rigid body: active bodies fall and collide, passive ones stay put (or follow their keys) and are hit. */
export interface BodyData {
  type: "active" | "passive";
  shape: "box" | "sphere" | "capsule" | "cylinder" | "hull" | "mesh";
  mass: number;
  friction: number;
  bounce: number;
  /** linear and angular damping (air resistance) */
  damp: number;
  angDamp: number;
  /** where the simulation starts: the object's place at the scene's first frame */
  rest?: { pos: V3; rot: V3 };
}

/**
 * A rigid body joint on an empty: holds body `a` to body `b` (or to the world when `b` is empty) at the empty's
 * place. Hinges turn and sliders slide along the empty's Z axis.
 */
export interface JointData {
  type: "fixed" | "hinge" | "slider" | "point" | "spring" | "rope";
  a: string | null;
  b: string | null;
  /** breaks when either body is hit harder than this (newtons; 0: never breaks) */
  breakAt: number;
  /** breaks when the joint itself carries more than this (newtons: the weight it holds up, the pull on it; 0: never) */
  loadAt?: number;
  /** rope: the longest it lets the bodies' middles (or the body and the empty, held to the world) be apart, m (0: as at the start) */
  length?: number;
  /** hinge: degrees, slider: metres */
  limit: boolean;
  lo: number;
  hi: number;
  /** spring: how hard it pulls back (N/m) and how much it calms the swing */
  stiff: number;
  damp: number;
  /** the two bodies still collide with each other */
  collide: boolean;
}

export const defaultJoint = (type: JointData["type"] = "fixed"): JointData => ({
  type,
  a: null,
  b: null,
  breakAt: 0,
  limit: false,
  lo: type === "slider" ? -1 : -45,
  hi: type === "slider" ? 1 : 45,
  stiff: 50,
  damp: 0.5,
  collide: false,
});

/** Particles bounce off this mesh. */
export interface CollisionData {
  bounce: number;
  friction: number;
  /** particles that touch it die */
  kill: boolean;
}

export type FieldType = "wind" | "force" | "vortex" | "turbulence" | "drag";

/** A force field on an empty: pushes particles and rigid bodies. Wind and vortex work along the empty's Z axis. */
export interface FieldData {
  type: FieldType;
  strength: number;
  /** beyond this distance the field fades out completely (0: everywhere) */
  radius: number;
  /** turbulence: the size of its swirls */
  size: number;
  seed: number;
}

/** A particle system on a mesh: particles thrown from its surface, or hair grown on it. */
export interface ParticleSet {
  id: string;
  name: string;
  on: boolean;
  kind: "emit" | "hair";
  count: number;
  seed: number;
  /** where on the mesh they start */
  from: "faces" | "verts" | "volume";
  /** emitted between these frames, each living `life` frames (less by up to `lifeRand` of it) */
  start: number;
  end: number;
  life: number;
  lifeRand: number;
  /** speed along the surface normal, random speed, a fixed velocity (m/s), and how much of the emitter's motion they take */
  normal: number;
  rand: number;
  vel: V3;
  inherit: number;
  gravity: number;
  drag: number;
  size: number;
  sizeRand: number;
  /** how a particle looks */
  look: "sphere" | "cube" | "object";
  inst?: string;
  /** random turning speed, degrees per second; or face along the motion */
  spin: number;
  align: boolean;
  showEmitter: boolean;
  /** hair: strand length, segments, randomness, droop under gravity (0…1), root thickness, colour */
  length: number;
  segs: number;
  hairRand: number;
  droop: number;
  thick: number;
  color: string;
  /** hair dynamics: strands swing with the emitter, fall under gravity, are blown by fields and lie on colliders */
  dyn?: HairDyn;
  /** hair: strands as a file had them (curves from Alembic), `segs + 1` points each in the emitter's space; grown
   *  from the mesh when there are none */
  groom?: { segs: number; pts: number[] };
}

export interface HairDyn {
  on: boolean;
  /** how firmly a strand keeps its groomed shape (0…1) */
  stiff: number;
  /** air resistance (0…1 per frame) */
  damp: number;
  /** strands lie on collision meshes and on the emitter itself */
  collide: boolean;
}

/**
 * Fluids (fluid.ts): a domain box holds the simulation (smoke and fire on a grid, or a liquid of particles meshed
 * into a surface); flow objects put smoke, fire or liquid in it; effectors are solid obstacles.
 */
export type FluidData =
  | {
      role: "domain";
      type: "smoke" | "liquid";
      /** cells along the box's longest side */
      res: number;
      /** smoke: how hot smoke rises and dense smoke sinks, curl kept, how fast it thins out and cools (per second) */
      heat: number;
      weight: number;
      swirl: number;
      fade: number;
      cool: number;
      /** fire: how long flames last (s) and how much smoke they leave */
      flameLife: number;
      soot: number;
      /** how dark and thick the smoke looks, and its colour */
      thick: number;
      color: string;
      /** how strongly fire lights the scene around it (0: not) */
      glow?: number;
      /** liquid: FLIP share (0 calm and viscous … 1 lively), particles per cell side, surface smoothing */
      flip: number;
      seeds: number;
      smooth: number;
      /** liquid: kg/m³ (how hard it pushes the rigid bodies that are effectors in it: they float or sink by it) */
      density?: number;
    }
  | {
      role: "flow";
      kind: "smoke" | "fire" | "liquid";
      /** liquid: fill the shape at the start, or pour in all the time */
      mode: "fill" | "inflow";
      /** smoke amount, heat, and starting velocity (m/s, world) */
      amount: number;
      temp: number;
      vel: V3;
      /** frames it gives off between */
      from: number;
      to: number;
    }
  | { role: "effector" };

/** Cloth or a soft body on a mesh (simulated in cloth.ts). */
export interface ClothData {
  kind: "cloth" | "soft";
  /** per vertex, kg */
  mass: number;
  /** 0…1: how much the edges resist stretching, the faces folding */
  stretch: number;
  bend: number;
  /** air drag, 1/s */
  damp: number;
  /** soft bodies: how firmly the volume is kept and the shape returns (0…1) */
  volume: number;
  shape: number;
  friction: number;
  /** how close it comes to colliders (and itself), m */
  thick: number;
  self: boolean;
  gravity: number;
  /** solver iterations per step */
  quality: number;
  /** vertices that go with the object instead of falling */
  pins?: number[];
  /** a vertex group ("vg:<name>" in the mesh's weights): weight 1 goes with the object, less is pulled back to it softly */
  pinGroup?: string;
  /** soft bodies: the air inside, as a share of the volume at rest (1 keeps it, more inflates: pillows, balloons) */
  pressure?: number;
  /** works both ways with the rigid bodies: they collide with it and it pushes them (simulated along with them) */
  couple?: boolean;
}

/**
 * A ragdoll on an armature: its bones (the ones that move the mesh) become bodies held together at their heads. Up
 * to frame `from` they go as the animation has them (and push what they hit); from then on the physics has them,
 * starting with the speed they had, the pose going over from the animation to the physics within `blend` frames.
 */
export interface RagdollData {
  on: boolean;
  from: number;
  blend: number;
  /** the whole body's mass (kg), shared out by the bones' sizes */
  mass: number;
  /** each bone's thickness, as a share of its length */
  thick: number;
  friction: number;
  bounce: number;
  /** how much the joints hold back turning (0: loose) */
  stiff: number;
  /** how far a bone may swing away from its rest pose against the bone above it, and twist about its length, degrees */
  swing?: number;
  twist?: number;
  /** muscles: how hard each bone is pulled to the animation's pose against the bone above it (0: none, 1: firmly) */
  muscle?: number;
  /** how hard the whole body is held where the animation has it (by its top bones; 0: free) */
  hold?: number;
  /** the bones hit each other (those touching in the rest pose excepted) */
  self?: boolean;
}

export interface PhysicsSet {
  gravity: V3;
  /** simulation steps per frame */
  substeps: number;
}

export interface Obj3 {
  id: string;
  name: string;
  kind: ObjKind;
  parent: string | null;
  pos: V3;
  rot: V3;
  scl: V3;
  visible: boolean;
  /** shown in the final render */
  render: boolean;
  /** shadow catcher: the mesh itself is not seen, only the shadows that fall on it (a floor under a video) */
  catcher?: boolean;
  /** seen only by the shadows it casts (a render layer of shadows) */
  castOnly?: boolean;
  /** casts no shadow */
  noCast?: boolean;
  mesh?: MeshData;
  /** auto-smooth angle (0 flat, 180 smooth) */
  smooth?: number;
  mods?: Modifier[];
  mat?: MatData;
  /** the model file it was imported from (its folder is where its pictures are looked for) */
  srcFile?: string;
  light?: LightData;
  cam?: CamData;
  arm?: ArmData;
  /** the armature's pose, by bone id */
  pose?: Record<string, PoseBone>;
  /** the armature that bends this mesh (its weights live in the mesh) */
  skin?: string;
  text?: TextData;
  body?: BodyData;
  /** an empty joining two rigid bodies */
  joint?: JointData;
  /** an armature's bones as rigid bodies */
  rag?: RagdollData;
  collision?: CollisionData;
  field?: FieldData;
  cloth?: ClothData;
  fluid?: FluidData;
  parts?: ParticleSet[];
  /** shape keys and the one edited in edit / sculpt mode (none: the basis) */
  shapes?: ShapeKey[];
  shapeActive?: string | null;
  /** constraints of the object, and of the armature's pose bones (by bone id) */
  cons?: Con[];
  bcons?: Record<string, BoneCon[]>;
  /** a lattice: the mesh is its grid of points (res along X, Y, Z), its rest grid fills -1…1 */
  lattice?: { res: V3; interp: "bspline" | "linear" };
  /** a metaball (meta.ts): its mesh is the surface of its family, built from the fields */
  meta?: MetaData;
  /** a vertex cache: the points for each frame (read from a USD file) */
  cache?: VertexCache;
  /** a collection instance's own playback speed (in a crowd each walks at its own pace; 1 when unset) */
  instRate?: number;
  /** a collection instance's colour: its copies' colours multiplied by it (in a crowd each a little different) */
  instTint?: string;
  /** (in the background worker only) the mesh as drawn, made on the page: its stack needs what only the page has */
  made?: MeshData;
  /** retopology: vertices moved in edit mode settle onto this object's surface (`offset` off it) */
  retopo?: { target: string; offset: number };
  /** a path for the path modifier and for following: the mesh is a chain of loose edges */
  path?: boolean;
  /** drawn as a wireframe in the viewport (boolean cutters, helpers) */
  wire?: boolean;
  /** the collections it is in */
  colls?: string[];
  /** an empty that shows a copy of a collection here (instancing: the copy follows the collection's objects) */
  instOf?: string;
  /** the copy plays the collection's animation this many frames later (a crowd: each one at its own time) */
  instOff?: number;
  /** an empty that is a light probe for the fast render (fastfx.ts) */
  probe?: ProbeData;
  /** a Grease Pencil object (an empty drawing strokes): layers, drawings, materials (gpencil.ts) */
  gp?: GPData;
  /** NLA strips playing actions on this object, and its drivers */
  nla?: Strip[];
  drivers?: Driver[];
  /** lower detail further from the camera: each level from that distance on keeps `ratio` of the triangles */
  lod?: { dist: number; ratio: number }[];
  /** a heavy mesh shown lighter in the viewport (the render draws all of it): its box, or a share of its triangles */
  proxy?: { kind: "box" | "lite"; ratio: number };
  /** bumped when the mesh or its modifiers change, so the viewport rebuilds the geometry */
  rev?: number;
}

export interface World {
  color: string;
  /** strength of the background's light on the scene */
  strength: number;
  /** an HDR/EXR/picture environment as a data or file URL */
  hdri?: string;
  hdriName?: string;
  /** the environment's turn around the vertical axis, degrees */
  hdriRot?: number;
  /** show the environment picture behind the scene */
  showBg: boolean;
  /** fog through the whole scene (in path tracing a volume that light scatters in: light shafts) */
  fog?: { on: boolean; color: string; density: number };
  /** the light group the world's light belongs to */
  group?: string;
}

/** Outlines drawn over the render: silhouettes, where objects meet, and creases sharper than `crease` degrees. */
export interface LineSet {
  on: boolean;
  /** pixels */
  width: number;
  color: string;
  crease: number;
  /** how far behind (a share of the distance) the next surface must be for an edge */
  depth: number;
  /** which objects get them: all, those whose material asks for them, or a collection's */
  by: "all" | "material" | "coll";
  coll?: string;
}

export interface RenderSet {
  w: number;
  h: number;
  /** "raster": fast GPU render; "path": path tracing (soft shadows, reflections, glass) */
  engine: "raster" | "path";
  samples: number;
  bounces: number;
  transparent: boolean;
  exposure: number;
  tone: "agx" | "aces" | "neutral" | "none";
  /** size of the textures node materials are baked into for path tracing */
  nodeTex?: number;
  /** depth of field in the fast render too, from the camera's f-stop and focus (path tracing always has it) */
  dof?: boolean;
  /** motion blur: the shutter open for this share of a frame, averaged over this many steps */
  mblur?: boolean;
  shutter?: number;
  mbSteps?: number;
  /** path tracing: how strongly the remaining noise is smoothed away (0: not) */
  denoise?: number;
  /** path tracing: "ai" takes the noise out with a neural network (Intel Open Image Denoise) instead */
  denoiser?: "ai";
  /** the AI denoiser in the path traced view too (after its first samples, and once they are all in) */
  viewDenoise?: boolean;
  /** path tracing, animation: how much each frame takes from the frames before it, moved along the motion (0 / unset: off) */
  temporal?: number;
  /** path tracing, adaptive sampling: each part of the picture stops once its noise is under this (0 / unset: off) */
  adaptive?: number;
  /** adaptive sampling: the samples every part takes at least (unset: a sixteenth of the samples, at least 8) */
  minSamples?: number;
  /** how the EXR of each frame is compressed (ZIP by default) */
  exrComp?: "none" | "zip" | "piz";
  /** extra pictures saved beside the render */
  passes?: Partial<Record<"depth" | "normal" | "ao" | "albedo" | "emission" | "mist" | "crypto" | "motion" | "lightgroups" | "exr", boolean>>;
  /** AOV passes: pictures of the materials' own values under these names (MatData.aov) */
  aovs?: string[];
  /** the fast render's extras: screen-space reflections, AO, contact shadows, light shafts */
  fx?: FastFx;
  /** where the mist pass starts and ends (metres from the camera; unset: the scene's near and far) */
  mist?: { start: number; end: number };
  lines?: LineSet;
  /** path tracing: smoke drawn over the traced picture (sharp), or traced as blocks of fog (in reflections, casting light) */
  smokePT?: "over" | "traced";
  /** render layers: the frame again with only some of the scene in it, each its own see-through picture (layers.ts) */
  layers?: RenderLayer[];
}

/** A render layer: the objects of some collections (all, when none are picked), with its own passes. */
export interface RenderLayer {
  id: string;
  name: string;
  on: boolean;
  colls: string[];
  /** the rest of the scene: left out, cut out of the picture (still hiding what is behind it), or only catching shadows */
  others: "hide" | "holdout" | "catch";
  /** only the shadows its objects cast on the rest */
  shadows?: boolean;
  /** its passes (unset: the render's) */
  passes?: RenderSet["passes"];
}

/** A video (or picture) from the project behind the scene: seen through the camera, and under the render. */
export interface Plate {
  mediaId: string;
  name: string;
  /** the timeline clip it came from: "Insert over the clip" puts the render on the track above it */
  clipId?: string;
  /** source seconds at the scene's first frame */
  start: number;
  /** how strongly it shows in the camera view, 0…1 */
  opacity: number;
  show: boolean;
  /** under the final render (otherwise the render is see-through where nothing is) */
  inRender: boolean;
  /** the clips "Insert over the clip" made (replaced when it is done again): the render, and its shading pass */
  over?: string;
  overAo?: string;
  /** the plate's clip as it was placed before it was stabilised (put back when the stabilising is taken off) */
  stab?: { clipId: string; pos: number[]; scale: number; scaleW: number; rot: number; anim: Record<string, boolean> };
}

/** A point followed through the video (x right, y down, 0…1 of the picture), by frame. */
export interface TrackPoint {
  id: string;
  /** frame → place */
  at: Record<number, [number, number]>;
  /** where the solve put it in the scene */
  p?: V3;
  /** its mean distance in pixels from where the solved camera sees it */
  err?: number;
  /** a point the user placed (kept when tracks are cleaned up) */
  manual?: boolean;
}

/** Camera tracking (match moving): points followed through the plate and the camera solved from them. */
export interface CamTrack {
  points: TrackPoint[];
  /** lens focal length in mm (on a 36 mm wide sensor); 0: find it */
  focal: number;
  /** the focal length the last solve found (when it was to find it) */
  focalFound?: number;
  /** the camera only turns (a tripod or a hand-held pan): no depth from the shot */
  tripod: boolean;
  /** the solved camera's id and its error in pixels */
  cam?: string;
  err?: number;
  /** the frame range followed */
  from?: number;
  to?: number;
  /** find the lens's distortion in the solve too */
  lens?: boolean;
  /** the lens's radial distortion (a view q, normalised by the focal length, shows at q·(1 + k1·|q|²)) */
  k1?: number;
  /** the solved focal length as a share of the picture's width */
  fw?: number;
  /** bend the render like the lens bent the shot (and straighten the plate in the viewport); on unless false */
  lensRender?: boolean;
  /** flat things followed by their four corners */
  planes?: PlaneTrack[];
}

/** A plane followed through the plate by the picture inside its four corners (top left, top right, bottom right, bottom left). */
export interface PlaneTrack {
  id: string;
  name: string;
  /** frame → the corners, 0…1 of the picture: x0, y0, x1, y1, x2, y2, x3, y3 */
  at: Record<number, number[]>;
  /** its width / height, found from the corners at the first frame it was made 3D */
  aspect?: number;
  /** the 3D plane it drives */
  obj?: string;
}

export interface Scene3 {
  name: string;
  objs: Obj3[];
  tracks: Track[];
  cam: string | null;
  frame: number;
  start: number;
  end: number;
  fps: number;
  world: World;
  render: RenderSet;
  physics?: PhysicsSet;
  plate?: Plate;
  /** a live clip on the video timeline: rendered again by itself after each change (live.ts); `fast`: with the
   *  fast engine whatever the render settings say */
  live?: { on: boolean; clipId: string | null; fast: boolean };
  track?: CamTrack;
  /** named groups of objects (shown, hidden and copied together; nested by `parent`) */
  colls?: Collection[];
  /** actions: pieces of animation the NLA strips of objects play */
  actions?: Action[];
  /** the compositor: a node graph over the finished render (comp.ts) */
  comp?: { use: boolean; graph: NodeGraph; linear?: boolean };
  /** the pose library (poselib.ts): bone poses by bone name */
  poses?: { id: string; name: string; bones: Record<string, PoseBone> }[];
  /** what the viewport shows of the animation: motion paths, onion skin (animtools.ts) */
  viz?: { paths: boolean; onion: boolean; before: number; after: number; step: number };
  /** the simulations' caches are kept in a file next to the scene (false: not) */
  simDisk?: boolean;
}

/** A named piece of animation: keys for properties of one object (the one whose strip plays it). */
export interface Action {
  id: string;
  name: string;
  tracks: { prop: string; keys: Key[] }[];
}

/** An action played on an object's NLA layer. */
export interface Strip {
  id: string;
  action: string;
  /** higher layers mix over lower ones */
  layer: number;
  /** the frame it starts, its speed (2: half as fast) and how many times it plays */
  start: number;
  scale: number;
  repeat: number;
  blend: "replace" | "add";
  influence: number;
  /** frames to fade in and out over */
  fadeIn: number;
  fadeOut: number;
  mute: boolean;
  /** before and after it, its first and last pose stay */
  hold: boolean;
}

/** A property worked out by a formula from other properties (`vars`), the frame and the time. */
export interface Driver {
  id: string;
  prop: string;
  /** which of the property's numbers (x, y, z…) */
  ch: number;
  expr: string;
  vars: { name: string; obj: string | null; prop: string; ch: number }[];
  on: boolean;
}

/** A collection: objects belong to it by their `colls`. */
export interface Collection {
  id: string;
  name: string;
  parent?: string | null;
  /** shown in the viewport and in the render */
  show: boolean;
  render: boolean;
  /** where its copies are put from (its objects' places are taken relative to this point) */
  origin?: V3;
  /** its copies play these frames over and over (a walk cycle: the last frame is the first again) */
  loop?: [number, number];
}

let seq = 0;
export const newId = () => `o${Date.now().toString(36)}${(seq++).toString(36)}`;

export const defaultMat = (color = "#cccccc"): MatData => ({
  color,
  metal: 0,
  rough: 0.5,
  emissive: "#ffffff",
  emit: 0,
  opacity: 1,
  transmission: 0,
  ior: 1.45,
  clearcoat: 0,
  sheen: 0,
});

export type Primitive = "cube" | "plane" | "grid" | "uvsphere" | "icosphere" | "cylinder" | "cone" | "torus";

export function primitiveMesh(p: Primitive): MeshData {
  switch (p) {
    case "cube":
      return cube(1);
    case "plane":
      return plane(2);
    case "grid":
      return grid(2, 10, 10);
    case "uvsphere":
      return uvSphere(1, 32, 16);
    case "icosphere":
      return icoSphere(1, 2);
    case "cylinder":
      return cylinder(1, 2, 32);
    case "cone":
      return cone(1, 2, 32);
    case "torus":
      return torus(1, 0.25, 48, 12);
  }
}

const base = (kind: ObjKind, name: string): Obj3 => ({ id: newId(), name, kind, parent: null, pos: [0, 0, 0], rot: [0, 0, 0], scl: [1, 1, 1], visible: true, render: true, rev: 0 });

export function meshObj(name: string, mesh: MeshData, smooth = 0): Obj3 {
  return { ...base("mesh", name), mesh, smooth, mods: [], mat: defaultMat() };
}

export function lightObj(name: string, type: LightType): Obj3 {
  const power = type === "sun" ? 3 : type === "area" ? 20 : type === "spot" ? 400 : 200;
  return { ...base("light", name), light: { type, color: "#ffffff", power, angle: 45, blend: 0.15, size: type === "area" ? 1 : 0.1, shadow: true } };
}

export function cameraObj(name: string): Obj3 {
  return { ...base("camera", name), cam: { fov: 40, near: 0.05, far: 500, ortho: false, orthoSize: 6, fstop: 0, focus: 6 } };
}

export const emptyObj = (name: string): Obj3 => base("empty", name);

/** An armature with one upright bone. */
export function armatureObj(name: string, bone: string): Obj3 {
  return { ...base("armature", name), arm: { bones: [{ id: newId(), name: bone, parent: null, head: [0, 0, 0], tail: [0, 1, 0], roll: 0, connect: false, deform: true }], inFront: true }, pose: {} };
}

export const defaultPhysics = (): PhysicsSet => ({ gravity: [0, -9.81, 0], substeps: 4 });

export const defaultRagdoll = (from: number): RagdollData => ({ on: true, from, blend: 4, mass: 70, thick: 0.25, friction: 0.6, bounce: 0, stiff: 0.5, swing: 80, twist: 35, muscle: 0, hold: 0, self: true });
export const defaultBody = (type: BodyData["type"] = "active"): BodyData => ({ type, shape: "hull", mass: 1, friction: 0.5, bounce: 0.1, damp: 0.04, angDamp: 0.1 });

export const defaultField = (type: FieldType = "wind"): FieldData => ({ type, strength: type === "wind" ? 5 : type === "drag" ? 1 : 3, radius: 0, size: 1, seed: 1 });

export const defaultParticles = (name: string, kind: ParticleSet["kind"] = "emit"): ParticleSet => ({
  id: newId(),
  name,
  on: true,
  kind,
  count: kind === "hair" ? 2000 : 1000,
  seed: 1,
  from: "faces",
  start: 1,
  end: 60,
  life: 60,
  lifeRand: 0.3,
  normal: 2,
  rand: 0.5,
  vel: [0, 0, 0],
  inherit: 0,
  gravity: 1,
  drag: 0,
  size: 0.04,
  sizeRand: 0.3,
  look: "sphere",
  spin: 0,
  align: false,
  showEmitter: true,
  length: 0.3,
  segs: 5,
  hairRand: 0.2,
  droop: 0.3,
  thick: 0.006,
  color: "#6b4a2b",
});

/** A new scene: a cube, a light and a camera looking at it. */
export function newScene(name: string, names: { cube: string; light: string; camera: string }): Scene3 {
  const c = meshObj(names.cube, primitiveMesh("cube"));
  const l = lightObj(names.light, "point");
  l.pos = [4, 6, 3];
  const cam = cameraObj(names.camera);
  cam.pos = [7, 5, 7];
  lookAt(cam, [0, 0, 0]);
  return {
    name,
    objs: [c, l, cam],
    tracks: [],
    cam: cam.id,
    frame: 1,
    start: 1,
    end: 120,
    fps: 30,
    world: { color: "#3a3d42", strength: 1, showBg: false },
    render: { w: 1920, h: 1080, engine: "raster", samples: 128, bounces: 6, transparent: false, exposure: 0, tone: "agx" },
  };
}

/** Turns an object (camera, light) to look at a point: its -Z towards it, Y up. */
export function lookAt(o: Obj3, at: V3) {
  const t = new Object3D();
  t.position.set(...o.pos);
  // cameras and lights look down their -Z; Object3D.lookAt turns +Z towards the point for other objects
  const c = new PerspectiveCamera();
  c.position.copy(t.position);
  c.lookAt(...at);
  const deg = 180 / Math.PI;
  o.rot = [c.rotation.x * deg, c.rotation.y * deg, c.rotation.z * deg];
}

/**
 * The mesh as drawn: after its modifiers (`render` uses the render subdivision levels). Modifiers that read other
 * objects (boolean, shrinkwrap, lattice, path) need the scene `s`; without it they are skipped.
 */
/** The modifiers as a cache key (without the bulky data that bumps the object's revision when it changes). */
export const modsKey = (mods: Modifier[] | undefined) => JSON.stringify(mods ?? null, (k, v) => (k === "disp" || k === "base" ? undefined : v));

export function finalMesh(o: Obj3, render = false, editing = false, base?: MeshData | null, s?: Scene3, stack?: Set<string>): MeshData | null {
  if (!o.mesh) return null;
  if (o.made && !base && !editing) return o.made;
  // a metaball: the surface of its family
  let m = base ?? (o.meta && s ? metaMesh(s, o, render) : o.mesh);
  // a vertex cache plays its points (not while the vertices are edited)
  if (o.cache && s && m && !base && !editing) m = cacheAt(o.cache, s.frame, m);
  if (editing) return m;
  const inStack = new Set(stack);
  inStack.add(o.id);
  const ctx = { s, render, final: (t: Obj3) => (inStack.has(t.id) ? null : finalMesh(t, render, false, null, s, inStack)) };
  for (const md of o.mods ?? []) {
    if (!md.on) continue;
    if (md.type === "subsurf") m = subdivide(m, render ? md.render : md.levels);
    else if (md.type === "mirror") m = mirror(m, md.axis);
    else if (md.type === "array") m = arrayCopies(m, md.count, md.offset);
    else if (md.type === "solidify") m = solidify(m, md.thick);
    // a level being sculpted is the mesh itself already
    else if (md.type === "multires") m = md.base ? m : multiresLevel(m, md, render ? md.render : md.sculpt);
    else m = runMod(m, md, o, ctx, inStack);
  }
  return m;
}

// ------------------------------------------------------------ animatable properties

const hexToRgb = (s: string): number[] => {
  const n = parseInt(s.replace("#", "").padEnd(6, "0").slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};
const rgbToHex = (v: number[]) => "#" + v.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")).join("");

export interface PropDef {
  get: (o: Obj3) => number[] | null;
  set: (o: Obj3, v: number[]) => void;
}

/** Everything that can carry keyframes, by track name. */
export const PROPS: Record<string, PropDef> = {
  pos: { get: (o) => o.pos.slice(), set: (o, v) => (o.pos = [v[0], v[1], v[2]]) },
  rot: { get: (o) => o.rot.slice(), set: (o, v) => (o.rot = [v[0], v[1], v[2]]) },
  scl: { get: (o) => o.scl.slice(), set: (o, v) => (o.scl = [v[0], v[1], v[2]]) },
  vis: { get: (o) => [o.visible ? 1 : 0], set: (o, v) => (o.visible = v[0] >= 0.5) },
  instOff: { get: (o) => (o.instOf ? [o.instOff ?? 0] : null), set: (o, v) => (o.instOff = v[0]) },
  "mat.color": { get: (o) => (o.mat ? hexToRgb(o.mat.color) : null), set: (o, v) => o.mat && (o.mat.color = rgbToHex(v)) },
  "mat.rough": { get: (o) => (o.mat ? [o.mat.rough] : null), set: (o, v) => o.mat && (o.mat.rough = v[0]) },
  "mat.metal": { get: (o) => (o.mat ? [o.mat.metal] : null), set: (o, v) => o.mat && (o.mat.metal = v[0]) },
  "mat.opacity": { get: (o) => (o.mat ? [o.mat.opacity] : null), set: (o, v) => o.mat && (o.mat.opacity = v[0]) },
  "mat.emit": { get: (o) => (o.mat ? [o.mat.emit] : null), set: (o, v) => o.mat && (o.mat.emit = v[0]) },
  "light.power": { get: (o) => (o.light ? [o.light.power] : null), set: (o, v) => o.light && (o.light.power = v[0]) },
  "light.color": { get: (o) => (o.light ? hexToRgb(o.light.color) : null), set: (o, v) => o.light && (o.light.color = rgbToHex(v)) },
  "cam.fov": { get: (o) => (o.cam ? [o.cam.fov] : null), set: (o, v) => o.cam && (o.cam.fov = v[0]) },
  "cam.focus": { get: (o) => (o.cam ? [o.cam.focus] : null), set: (o, v) => o.cam && (o.cam.focus = v[0]) },
};

const POSE = /^pose\.(.+)\.(pos|rot|scl)$/;
const SHAPE = /^shape\.(.+)$/;
const CON = /^con\.([^.]+)\.(mix|offset)$/;
const BCON = /^bcon\.([^.]+)\.([^.]+)\.mix$/;
const NLA = /^nla\.([^.]+)\.influence$/;
/** A pose bone's value as a property ("pose.<bone>.rot"). */
function poseProp(bone: string, k: "pos" | "rot" | "scl"): PropDef {
  const id = k === "scl" ? [1, 1, 1] : [0, 0, 0];
  return {
    get: (o) => (o.arm?.bones.some((b) => b.id === bone) ? (o.pose?.[bone]?.[k] ?? id).slice() : null),
    set: (o, v) => {
      if (!o.arm) return;
      const p = ((o.pose ??= {})[bone] ??= { pos: [0, 0, 0], rot: [0, 0, 0], scl: [1, 1, 1] });
      p[k] = [v[0], v[1], v[2]];
    },
  };
}
/** The property behind a track name (the fixed ones, and pose bones). */
export function propDef(name: string): PropDef | undefined {
  const m = POSE.exec(name);
  if (m) return poseProp(m[1], m[2] as "pos" | "rot" | "scl");
  const sk = SHAPE.exec(name);
  if (sk)
    return {
      get: (o) => {
        const k = o.shapes?.find((x) => x.id === sk[1]);
        return k ? [k.value] : null;
      },
      set: (o, v) => {
        const k = o.shapes?.find((x) => x.id === sk[1]);
        if (k) k.value = v[0];
      },
    };
  const c = CON.exec(name);
  if (c)
    return {
      get: (o) => {
        const x = o.cons?.find((y) => y.id === c[1]) as Record<string, unknown> | undefined;
        return x && typeof x[c[2]] === "number" ? [x[c[2]] as number] : null;
      },
      set: (o, v) => {
        const x = o.cons?.find((y) => y.id === c[1]) as Record<string, unknown> | undefined;
        if (x) x[c[2]] = v[0];
      },
    };
  const nl = NLA.exec(name);
  if (nl)
    return {
      get: (o) => {
        const x = o.nla?.find((y) => y.id === nl[1]);
        return x ? [x.influence] : null;
      },
      set: (o, v) => {
        const x = o.nla?.find((y) => y.id === nl[1]);
        if (x) x.influence = Math.max(0, Math.min(1, v[0]));
      },
    };
  const bc = BCON.exec(name);
  if (bc)
    return {
      get: (o) => {
        const x = o.bcons?.[bc[1]]?.find((y) => y.id === bc[2]);
        return x ? [x.mix] : null;
      },
      set: (o, v) => {
        const x = o.bcons?.[bc[1]]?.find((y) => y.id === bc[2]);
        if (x) x.mix = v[0];
      },
    };
  return PROPS[name];
}

// ------------------------------------------------------------ hierarchy

export const byId = (s: Scene3, id: string | null | undefined) => (id ? s.objs.find((o) => o.id === id) : undefined);
export const childrenOf = (s: Scene3, id: string | null) => s.objs.filter((o) => o.parent === id);

/** True when `id` is `anc` or below it (a parent cannot move under its own child). */
export function isUnder(s: Scene3, id: string, anc: string): boolean {
  for (let o = byId(s, id); o; o = byId(s, o.parent)) if (o.id === anc) return true;
  return false;
}

/** A name not used yet in the scene: "Cube", "Cube.001"… */
export function uniqueName(s: Scene3, name: string): string {
  const stem = name.replace(/\.\d{3}$/, "");
  const used = new Set(s.objs.map((o) => o.name));
  if (!used.has(stem)) return stem;
  for (let i = 1; ; i++) {
    const n = `${stem}.${String(i).padStart(3, "0")}`;
    if (!used.has(n)) return n;
  }
}

export const cloneScene = (s: Scene3): Scene3 => structuredClone(s);

type SimHook = (s: Scene3, f: number) => void;
let simHook: SimHook | null = null;
/** The simulations (sim.ts) put their objects in place after the keys are applied. */
export const setSimHook = (h: SimHook) => (simHook = h);

/** Sets every animated property to its value at frame `f` (and simulated bodies to their place). */
export function applyFrame(s: Scene3, f: number) {
  // keyed strip influences first (they decide how the strips mix), then the strips, then the object's own keys
  for (const tr of s.tracks) {
    if (!tr.prop.startsWith("nla.")) continue;
    const o = byId(s, tr.obj);
    const v = o && evalTrack(tr, f);
    if (o && v) propDef(tr.prop)?.set(o, v);
  }
  for (const o of s.objs) if (o.nla?.length) applyNla(s, o, f, propDef);
  for (const tr of s.tracks) {
    const o = byId(s, tr.obj);
    const def = propDef(tr.prop);
    if (!o || !def) continue;
    const v = evalTrack(tr, f);
    if (v) def.set(o, v);
  }
  applyDrivers(s, f, propDef);
  simHook?.(s, f);
}

/** Puts simulated objects in place again (after a setting they depend on changed). */
export const applySim = (s: Scene3) => simHook?.(s, s.frame);
