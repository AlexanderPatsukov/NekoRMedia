// The built-in 3D avatar: a cat-eared mannequin made here in code and saved as a real VRM 1.0 file in memory (glTF
// binary plus the VRMC_vrm extension: humanoid bones, expressions, look-at), then loaded like any VRM. So it needs no
// download, and the whole VRM path (bones, blendshapes, eyes) is tried by it.
import {
  BufferGeometry,
  CapsuleGeometry,
  ConeGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  SphereGeometry,
  Vector3,
  type ColorRepresentation,
} from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { FINGER_NAMES, fingerBone } from "./humanoid";
import type { Side } from "./solve";

const mat = (c: ColorRepresentation, rough = 0.6) => new MeshStandardMaterial({ color: c, roughness: rough, metalness: 0 });

/** A capsule from the bone's origin along `dir` (`len` long, `r` thick), as a child of `bone`. */
function limb(bone: Object3D, dir: Vector3, len: number, r: number, m: MeshStandardMaterial, name: string) {
  const g = new CapsuleGeometry(r, Math.max(0.001, len - 2 * r), 4, 10);
  const mesh = new Mesh(g, m);
  mesh.name = name;
  const d = dir.clone().normalize();
  mesh.position.copy(d.clone().multiplyScalar(len / 2));
  mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), d);
  bone.add(mesh);
  return mesh;
}

/** A mesh whose morph targets are its own shape scaled (`[name, sx, sy, sz, dy]`). */
function morphing(base: BufferGeometry, shapes: [string, number, number, number, number][]) {
  const p = base.getAttribute("position");
  base.morphAttributes.position = shapes.map(([, sx, sy, sz, dy]) => {
    const a = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) {
      a[i * 3] = p.getX(i) * sx;
      a[i * 3 + 1] = p.getY(i) * sy + dy;
      a[i * 3 + 2] = p.getZ(i) * sz;
    }
    return new Float32BufferAttribute(a, 3);
  });
  const m = new Mesh(base);
  m.morphTargetDictionary = Object.fromEntries(shapes.map(([n], i) => [n, i]));
  m.morphTargetInfluences = shapes.map(() => 0);
  return m;
}

const MOUTH = [
  ["aa", 1.1, 4.2, 1, -0.006],
  ["ih", 1.3, 1.8, 1, -0.002],
  ["ou", 0.6, 2.4, 1.2, -0.003],
  ["ee", 1.6, 1.6, 1, -0.001],
  ["oh", 0.85, 3.2, 1.1, -0.005],
] as [string, number, number, number, number][];

/** The mannequin as a three.js scene: bones named as VRM's, meshes hung on them (no skinning: rigid parts). */
export function mannequinScene(): { root: Group; bones: Record<string, Object3D>; morphs: Record<string, Mesh> } {
  const root = new Group();
  root.name = "NekoBot";
  const bones: Record<string, Object3D> = {};
  const bone = (name: string, parent: Object3D | null, x: number, y: number, z: number) => {
    const b = new Object3D();
    b.name = name;
    b.position.set(x, y, z);
    (parent ?? root).add(b);
    bones[name] = b;
    return b;
  };
  const suit = mat("#3d4a63"),
    skin = mat("#f3ddd0", 0.7),
    accent = mat("#e8789a", 0.5),
    dark = mat("#1d2230", 0.4);
  const hips = bone("hips", null, 0, 0.95, 0);
  const spine = bone("spine", hips, 0, 0.1, 0);
  const chest = bone("chest", spine, 0, 0.14, 0);
  const upperChest = bone("upperChest", chest, 0, 0.12, 0);
  const neck = bone("neck", upperChest, 0, 0.14, 0);
  const head = bone("head", neck, 0, 0.08, 0);
  // the body: a torso of capsules
  limb(hips, new Vector3(0, 1, 0), 0.16, 0.13, suit, "pelvisMesh");
  limb(spine, new Vector3(0, 1, 0), 0.16, 0.12, suit, "bellyMesh");
  limb(chest, new Vector3(0, 1, 0), 0.2, 0.14, suit, "chestMesh");
  limb(upperChest, new Vector3(0, 1, 0), 0.12, 0.16, suit, "upperChestMesh");
  limb(neck, new Vector3(0, 1, 0), 0.1, 0.045, skin, "neckMesh");
  // the head: a ball with cat ears, eyes on eye bones, a mouth with five shapes
  const skull = new Mesh(new SphereGeometry(0.12, 32, 24), skin);
  skull.name = "headMesh";
  skull.position.set(0, 0.11, 0);
  skull.scale.set(1, 1.04, 0.98);
  head.add(skull);
  const hair = new Mesh(new SphereGeometry(0.127, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), dark);
  hair.name = "hairMesh";
  hair.position.set(0, 0.115, -0.006);
  hair.rotation.x = -0.25;
  head.add(hair);
  for (const s of [1, -1]) {
    const ear = new Mesh(new ConeGeometry(0.05, 0.09, 4), dark);
    ear.name = s > 0 ? "earLMesh" : "earRMesh";
    ear.position.set(0.075 * s, 0.22, -0.01);
    ear.rotation.set(0, Math.PI / 4, -0.38 * s);
    head.add(ear);
    const inner = new Mesh(new ConeGeometry(0.03, 0.06, 4), accent);
    inner.name = s > 0 ? "earLInMesh" : "earRInMesh";
    inner.position.set(0.073 * s, 0.212, 0.008);
    inner.rotation.set(0, Math.PI / 4, -0.38 * s);
    head.add(inner);
  }
  const morphs: Record<string, Mesh> = {};
  for (const [side, s] of [
    ["left", 1],
    ["right", -1],
  ] as const) {
    const eye = bone(`${side}Eye`, head, 0.042 * s, 0.115, 0.098);
    const iris = morphing(new SphereGeometry(0.016, 20, 14), [
      ["close", 1.15, 0.08, 1, -0.004],
      ["happy", 1.15, 0.12, 1, 0.006],
    ]);
    iris.material = dark;
    iris.name = `${side}EyeIris`;
    iris.position.set(0, 0, 0.004);
    iris.scale.set(1, 1.2, 0.4);
    eye.add(iris);
    morphs[side] = iris;
  }
  const mouth = morphing(new SphereGeometry(0.018, 20, 10), MOUTH);
  mouth.material = mat("#9b3a4a", 0.5);
  mouth.name = "mouthMesh";
  mouth.position.set(0, 0.052, 0.112);
  mouth.scale.set(1, 0.22, 0.35);
  head.add(mouth);
  morphs.mouth = mouth;
  // arms, T-pose (+X is the model's left: it faces +Z)
  for (const side of ["L", "R"] as Side[]) {
    const s = side === "L" ? 1 : -1;
    const n = side === "L" ? "left" : "right";
    const sh = bone(`${n}Shoulder`, upperChest, 0.03 * s, 0.1, 0);
    const ua = bone(`${n}UpperArm`, sh, 0.12 * s, 0, 0);
    const la = bone(`${n}LowerArm`, ua, 0.26 * s, 0, 0);
    const hand = bone(`${n}Hand`, la, 0.24 * s, 0, 0);
    limb(sh, new Vector3(s, 0, 0), 0.12, 0.05, suit, `${n}ShoulderMesh`);
    limb(ua, new Vector3(s, 0, 0), 0.26, 0.045, suit, `${n}UpperArmMesh`);
    limb(la, new Vector3(s, 0, 0), 0.24, 0.038, skin, `${n}LowerArmMesh`);
    const palm = new Mesh(new SphereGeometry(0.045, 16, 10), skin);
    palm.name = `${n}PalmMesh`;
    palm.scale.set(1, 0.45, 0.95);
    palm.position.set(0.045 * s, 0, 0);
    hand.add(palm);
    // fingers: where each starts on the palm (x out, z toward the thumb's side, which is the front)
    const starts: [number, number, number][] = [
      [0.02, -0.012, 0.04],
      [0.085, 0, 0.032],
      [0.09, 0, 0.011],
      [0.085, 0, -0.01],
      [0.075, -0.004, -0.03],
    ];
    const lens = [
      [0.035, 0.03, 0.026],
      [0.04, 0.026, 0.022],
      [0.045, 0.028, 0.024],
      [0.042, 0.026, 0.022],
      [0.034, 0.02, 0.018],
    ];
    for (let f = 0; f < 5; f++) {
      let parent: Object3D = hand;
      const dir = f === 0 ? new Vector3(0.6 * s, -0.15, 0.8).normalize() : new Vector3(s, 0, 0);
      let at = new Vector3(starts[f][0] * s, starts[f][1], starts[f][2]);
      for (let j = 0; j < 3; j++) {
        const b = bone(fingerBone(side, f, j), parent, at.x, at.y, at.z);
        limb(b, dir, lens[f][j], f === 0 ? 0.011 : 0.009, skin, `${n}${FINGER_NAMES[f]}${j}Mesh`);
        parent = b;
        at = dir.clone().multiplyScalar(lens[f][j]);
      }
    }
    // legs
    const ul = bone(`${n}UpperLeg`, hips, 0.09 * s, -0.05, 0);
    const ll = bone(`${n}LowerLeg`, ul, 0, -0.42, 0);
    const foot = bone(`${n}Foot`, ll, 0, -0.4, 0);
    limb(ul, new Vector3(0, -1, 0), 0.42, 0.065, suit, `${n}UpperLegMesh`);
    limb(ll, new Vector3(0, -1, 0), 0.4, 0.052, suit, `${n}LowerLegMesh`);
    limb(foot, new Vector3(0, -0.2, 1), 0.16, 0.045, dark, `${n}FootMesh`);
  }
  return { root, bones, morphs };
}

// ------------------------------------------------------------ as a VRM file

interface GltfJson {
  nodes: { name?: string; mesh?: number }[];
  meshes?: { extras?: { targetNames?: string[] } }[];
  extensionsUsed?: string[];
  extensions?: Record<string, unknown>;
}

/** A glTF binary's JSON, changed by `edit`, put back (the binary chunk kept). */
export function editGlb(glb: ArrayBuffer, edit: (json: GltfJson) => void): ArrayBuffer {
  const dv = new DataView(glb);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("not a glTF binary");
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))) as GltfJson;
  edit(json);
  let text = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (text.length % 4)) % 4;
  if (pad) {
    const t2 = new Uint8Array(text.length + pad).fill(0x20);
    t2.set(text);
    text = t2;
  }
  const rest = new Uint8Array(glb, 20 + jsonLen);
  const out = new Uint8Array(20 + text.length + rest.length);
  const o = new DataView(out.buffer);
  o.setUint32(0, 0x46546c67, true);
  o.setUint32(4, 2, true);
  o.setUint32(8, out.length, true);
  o.setUint32(12, text.length, true);
  o.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.set(rest, 20 + text.length);
  return out.buffer;
}

/** The mannequin as a VRM 1.0 file (glTF binary). */
export async function mannequinVrm(): Promise<ArrayBuffer> {
  const { root, bones, morphs } = mannequinScene();
  const glb = (await new GLTFExporter().parseAsync(root, { binary: true })) as ArrayBuffer;
  return editGlb(glb, (json) => {
    const nodeOf = (name: string) => json.nodes.findIndex((n) => n.name === name);
    const humanBones: Record<string, { node: number }> = {};
    for (const name of Object.keys(bones)) {
      const i = nodeOf(name);
      if (i >= 0) humanBones[name] = { node: i };
    }
    const bind = (mesh: Mesh, target: string, weight = 1) => {
      const node = nodeOf(mesh.name);
      return { node, index: mesh.morphTargetDictionary![target], weight };
    };
    const expr = (binds: ReturnType<typeof bind>[], extra: Record<string, unknown> = {}) => ({ morphTargetBinds: binds, isBinary: false, ...extra });
    const preset: Record<string, unknown> = {
      blink: expr([bind(morphs.left, "close"), bind(morphs.right, "close")]),
      blinkLeft: expr([bind(morphs.left, "close")]),
      blinkRight: expr([bind(morphs.right, "close")]),
      happy: expr([bind(morphs.left, "happy"), bind(morphs.right, "happy"), bind(morphs.mouth, "ee", 0.4)], { overrideBlink: "block" }),
      angry: expr([bind(morphs.left, "close", 0.3), bind(morphs.right, "close", 0.3)]),
      sad: expr([bind(morphs.left, "close", 0.2), bind(morphs.right, "close", 0.2), bind(morphs.mouth, "ou", 0.2)]),
      relaxed: expr([bind(morphs.left, "close", 0.4), bind(morphs.right, "close", 0.4)]),
      surprised: expr([bind(morphs.mouth, "oh", 0.6)]),
    };
    for (const [m] of MOUTH) preset[m] = expr([bind(morphs.mouth, m)]);
    json.extensionsUsed = [...(json.extensionsUsed ?? []), "VRMC_vrm"];
    json.extensions = {
      ...(json.extensions ?? {}),
      VRMC_vrm: {
        specVersion: "1.0",
        meta: {
          name: "NekoBot",
          version: "1",
          authors: ["NekoVideo"],
          licenseUrl: "https://vrm.dev/licenses/1.0/",
          avatarPermission: "everyone",
          commercialUsage: "corporation",
          creditNotation: "unnecessary",
          allowRedistribution: true,
          modification: "allowModificationRedistribution",
        },
        humanoid: { humanBones },
        expressions: { preset },
        lookAt: {
          type: "bone",
          offsetFromHeadBone: [0, 0.115, 0.1],
          rangeMapHorizontalInner: { inputMaxValue: 90, outputScale: 20 },
          rangeMapHorizontalOuter: { inputMaxValue: 90, outputScale: 20 },
          rangeMapVerticalDown: { inputMaxValue: 90, outputScale: 14 },
          rangeMapVerticalUp: { inputMaxValue: 90, outputScale: 14 },
        },
      },
    };
  });
}
