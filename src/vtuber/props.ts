// Things worn or held by a 3D avatar: built-in ones (cat ears, a headset, glasses, a halo, a cup) or a file (a GLB/glTF
// model, or a PNG/JPG picture on a flat card), each fixed to one of the model's bones and moving with it. Where and how
// big is in the model's head sizes (the top of its head above the head bone), so one setting fits most models.
import {
  BoxGeometry,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  PlaneGeometry,
  SRGBColorSpace,
  Box3,
  Euler,
  Quaternion,
  TextureLoader,
  TorusGeometry,
  Vector3,
  type Material,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

export type PropBone = "head" | "chest" | "hips" | "leftHand" | "rightHand";
export const PROP_BONES: PropBone[] = ["head", "chest", "hips", "leftHand", "rightHand"];
export const BUILTIN_PROPS = ["ears", "headset", "glasses", "halo", "cup"] as const;
export type BuiltinProp = (typeof BUILTIN_PROPS)[number];

export interface PropSpec {
  id: string;
  /** "builtin:ears" … or a file's path */
  src: string;
  bone: PropBone;
  /** from the bone, in head sizes: x toward the model's left, y up, z forward (toward the camera) */
  x: number;
  y: number;
  z: number;
  /** turn about the up line and tilt forward (degrees) */
  turn: number;
  tilt: number;
  /** its size in head sizes */
  scale: number;
  /** a built-in one's colour */
  color: string;
  on: boolean;
}

const DEFAULTS: Record<BuiltinProp, Omit<PropSpec, "id" | "src">> = {
  ears: { bone: "head", x: 0, y: 0.82, z: -0.05, turn: 0, tilt: 0, scale: 1.25, color: "#2b2733", on: true },
  headset: { bone: "head", x: 0, y: 0.5, z: 0, turn: 0, tilt: 0, scale: 1.1, color: "#202028", on: true },
  glasses: { bone: "head", x: 0, y: 0.42, z: 0.5, turn: 0, tilt: 0, scale: 0.75, color: "#1a1a1a", on: true },
  halo: { bone: "head", x: 0, y: 1.25, z: 0, turn: 0, tilt: 10, scale: 0.8, color: "#ffd75e", on: true },
  cup: { bone: "rightHand", x: 0, y: -0.05, z: 0.25, turn: 0, tilt: 0, scale: 0.45, color: "#f4f1ea", on: true },
};

/** A new thing to wear: a built-in one with its usual place, or a file (on the head, its size about the head's). */
export function newProp(src: string, id = `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`): PropSpec {
  const b = src.startsWith("builtin:") ? (src.slice(8) as BuiltinProp) : null;
  const d = b && DEFAULTS[b] ? DEFAULTS[b] : { bone: "head" as PropBone, x: 0, y: 0.6, z: 0, turn: 0, tilt: 0, scale: 1, color: "#ffffff", on: true };
  return { id, src, ...d };
}

/** Saved things made whole (a bad one dropped). */
export function normalizeProps(v: unknown): PropSpec[] {
  if (!Array.isArray(v)) return [];
  const num = (x: unknown, d: number, lo: number, hi: number) => (typeof x === "number" && Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : d);
  const out: PropSpec[] = [];
  for (const o of v.slice(0, 16)) {
    if (!o || typeof o !== "object") continue;
    const p = o as Partial<PropSpec>;
    if (typeof p.src !== "string" || !p.src) continue;
    if (p.src.startsWith("builtin:") && !BUILTIN_PROPS.includes(p.src.slice(8) as BuiltinProp)) continue;
    const d = newProp(p.src, typeof p.id === "string" && p.id ? p.id : undefined);
    out.push({
      ...d,
      bone: PROP_BONES.includes(p.bone as PropBone) ? (p.bone as PropBone) : d.bone,
      x: num(p.x, d.x, -5, 5),
      y: num(p.y, d.y, -5, 5),
      z: num(p.z, d.z, -5, 5),
      turn: num(p.turn, d.turn, -180, 180),
      tilt: num(p.tilt, d.tilt, -180, 180),
      scale: num(p.scale, d.scale, 0.05, 10),
      color: typeof p.color === "string" && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : d.color,
      on: p.on !== false,
    });
  }
  return out;
}

// ------------------------------------------------------------ built-in things (about one unit across, the origin
// where they sit on the bone)

const mat = (color: string, o: Partial<{ emissive: string; rough: number }> = {}) =>
  new MeshStandardMaterial({ color, roughness: o.rough ?? 0.55, metalness: 0.05, emissive: o.emissive ?? "#000000" });

export function builtinProp(kind: BuiltinProp, color: string): Object3D {
  const g = new Group();
  g.name = `prop:${kind}`;
  if (kind === "ears") {
    for (const s of [1, -1]) {
      const ear = new Mesh(new ConeGeometry(0.17, 0.36, 4, 1), mat(color));
      ear.position.set(0.32 * s, 0.12, 0);
      ear.rotation.set(0, Math.PI / 4, -0.28 * s);
      const inner = new Mesh(new ConeGeometry(0.1, 0.24, 4, 1), mat("#f2a7bd"));
      inner.position.set(0, -0.03, 0.05);
      ear.add(inner);
      g.add(ear);
    }
  } else if (kind === "headset") {
    const band = new Mesh(new TorusGeometry(0.52, 0.035, 8, 32, Math.PI), mat(color));
    g.add(band);
    for (const s of [1, -1]) {
      const cup = new Mesh(new CylinderGeometry(0.17, 0.17, 0.09, 24), mat(color));
      cup.rotation.z = Math.PI / 2;
      cup.position.set(0.54 * s, -0.05, 0);
      g.add(cup);
    }
    const boom = new Mesh(new CylinderGeometry(0.018, 0.018, 0.5, 8), mat(color));
    boom.position.set(-0.45, -0.3, 0.22);
    boom.rotation.set(Math.PI / 2.6, 0, -0.5);
    const mic = new Mesh(new CylinderGeometry(0.045, 0.045, 0.08, 12), mat("#3a3a44"));
    mic.position.set(-0.3, -0.42, 0.42);
    mic.rotation.x = Math.PI / 2;
    g.add(boom, mic);
  } else if (kind === "glasses") {
    for (const s of [1, -1]) {
      const rim = new Mesh(new TorusGeometry(0.17, 0.022, 8, 28), mat(color, { rough: 0.3 }));
      rim.position.set(0.22 * s, 0, 0);
      const lens = new Mesh(new CylinderGeometry(0.16, 0.16, 0.005, 28), new MeshStandardMaterial({ color: "#9fc4e8", transparent: true, opacity: 0.25, roughness: 0.1 }));
      lens.rotation.x = Math.PI / 2;
      rim.add(lens);
      const arm = new Mesh(new BoxGeometry(0.02, 0.02, 0.55), mat(color));
      arm.position.set(0.39 * s, 0.02, -0.27);
      g.add(rim, arm);
    }
    const bridge = new Mesh(new BoxGeometry(0.1, 0.02, 0.02), mat(color));
    bridge.position.y = 0.04;
    g.add(bridge);
  } else if (kind === "halo") {
    const ring = new Mesh(new TorusGeometry(0.4, 0.04, 10, 40), mat(color, { emissive: color, rough: 0.3 }));
    ring.rotation.x = Math.PI / 2;
    g.add(ring);
  } else if (kind === "cup") {
    const body = new Mesh(new CylinderGeometry(0.3, 0.25, 0.6, 24, 1, true), new MeshStandardMaterial({ color, roughness: 0.4, side: DoubleSide }));
    const bottom = new Mesh(new CylinderGeometry(0.25, 0.25, 0.02, 24), mat(color));
    bottom.position.y = -0.3;
    const drink = new Mesh(new CylinderGeometry(0.28, 0.28, 0.01, 24), mat("#5b3a24"));
    drink.position.y = 0.2;
    const handle = new Mesh(new TorusGeometry(0.15, 0.04, 8, 16, Math.PI), mat(color));
    handle.position.set(0.3, 0, 0);
    handle.rotation.z = -Math.PI / 2;
    g.add(body, bottom, drink, handle);
  }
  return g;
}

/** A file as a thing: a GLB/glTF model or a picture (on a card), scaled to about one unit, its middle at the origin. */
export async function fileProp(bytes: Uint8Array, name: string): Promise<Object3D> {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  let obj: Object3D;
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: ext === "jpg" ? "image/jpeg" : `image/${ext}` }));
    try {
      const tex = await new TextureLoader().loadAsync(url);
      tex.colorSpace = SRGBColorSpace;
      const img = tex.image as { width: number; height: number };
      const a = img.width && img.height ? img.width / img.height : 1;
      obj = new Mesh(new PlaneGeometry(a >= 1 ? 1 : a, a >= 1 ? 1 / a : 1), new MeshBasicMaterial({ map: tex, transparent: true, side: DoubleSide, alphaTest: 0.02 }));
    } finally {
      URL.revokeObjectURL(url);
    }
  } else {
    const gltf = await new GLTFLoader().parseAsync(bytes.slice().buffer as ArrayBuffer, "");
    obj = gltf.scene;
  }
  const g = new Group();
  g.name = `prop:${name}`;
  g.add(obj);
  obj.updateMatrixWorld(true);
  const box = new Box3().setFromObject(obj);
  if (!box.isEmpty()) {
    const size = box.getSize(new Vector3());
    const k = 1 / Math.max(1e-6, size.x, size.y, size.z);
    obj.scale.multiplyScalar(k);
    obj.position.sub(box.getCenter(new Vector3()).multiplyScalar(k));
  }
  return g;
}

/**
 * Fixes `obj` to `bone` (the model in its rest pose): at the bone's place plus the offset, `unit` metres a head size,
 * turned in the model's world (it faces the camera along +z).
 */
export function fixProp(obj: Object3D, spec: PropSpec, bone: Object3D, unit: number) {
  bone.updateMatrixWorld(true);
  const at = bone.getWorldPosition(new Vector3()).add(new Vector3(spec.x, spec.y, spec.z).multiplyScalar(unit));
  // put in the world first (on the model's root), then moved under the bone keeping where it is
  let root: Object3D = bone;
  while (root.parent) root = root.parent;
  root.add(obj);
  obj.position.copy(root.worldToLocal(at.clone()));
  obj.quaternion.copy(root.getWorldQuaternion(new Quaternion()).invert().multiply(new Quaternion().setFromEuler(new Euler((spec.tilt * Math.PI) / 180, (spec.turn * Math.PI) / 180, 0, "YXZ"))));
  const rs = root.getWorldScale(new Vector3());
  obj.scale.setScalar((spec.scale * unit) / Math.max(1e-6, rs.x));
  obj.updateMatrixWorld(true);
  bone.attach(obj);
}

/** Frees a thing's GPU memory. */
export function disposeProp(obj: Object3D) {
  obj.removeFromParent();
  obj.traverse((o) => {
    const m = o as Mesh;
    if (!m.isMesh) return;
    m.geometry.dispose();
    for (const x of (Array.isArray(m.material) ? m.material : [m.material]) as Material[]) {
      for (const v of Object.values(x)) if (v && typeof v === "object" && "isTexture" in v) (v as { dispose(): void }).dispose();
      x.dispose();
    }
  });
}
