// 3D avatars: VRM (0.x and 1.0, through @pixiv/three-vrm: humanoid bones, expressions, look-at, spring-bone hair and
// cloth) and plain glTF/GLB humanoids (bones found by their names, mouth and eyes by their morph targets' names).
import { Box3, Mesh, Object3D, Vector3, type LoadingManager, type SkinnedMesh } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils, type VRM } from "@pixiv/three-vrm";
import { HumanoidDriver, bonesByName, type DriveOpts } from "./humanoid";
import type { RigState } from "./solve";
import { dressModel, fbxScene, type Dress, type Pic } from "./fbxavatar";
import { Springs } from "./springs";

/** ARKit's 52 face blendshapes (what MediaPipe gives and "perfect sync" models have). */
export const ARKIT = [
  "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight", "cheekPuff", "cheekSquintLeft", "cheekSquintRight",
  "eyeBlinkLeft", "eyeBlinkRight", "eyeLookDownLeft", "eyeLookDownRight", "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft", "eyeLookOutRight",
  "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight", "eyeWideLeft", "eyeWideRight", "jawForward", "jawLeft", "jawOpen", "jawRight",
  "mouthClose", "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight", "mouthFunnel", "mouthLeft", "mouthLowerDownLeft",
  "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight", "mouthRollLower", "mouthRollUpper", "mouthShrugLower",
  "mouthShrugUpper", "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight", "mouthUpperUpLeft", "mouthUpperUpRight",
  "noseSneerLeft", "noseSneerRight", "tongueOut",
];

/** A name made plain for matching: any script's letters and digits, lower case, full-width forms folded ("ｳｨﾝｸ２右" → "ウィンク2右"). */
const key = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

export interface Avatar3D {
  kind: "vrm" | "gltf";
  name: string;
  scene: Object3D;
  driver: HumanoidDriver;
  /** "perfect sync": the model has the 52 ARKit shapes, driven one by one */
  perfectSync: boolean;
  /** what the model's face can do (expression or morph target names) */
  faces: string[];
  /** an FBX's materials, whose pictures and colours can be changed */
  dress?: Dress;
  update(st: RigState, dt: number, t: number, o: DriveOpts): void;
  /** a humanoid bone as the skin follows it (things are fixed to it), or null */
  bone(name: string): Object3D | null;
  /** the model in its rest pose (until the next update) */
  restPose(): void;
  /** how many bones swing (spring bones) */
  springs: number;
  dispose(): void;
}

/** A VRM's or glTF's file (its bytes) as an avatar. */
export async function loadAvatar3D(buf: ArrayBuffer, name: string): Promise<Avatar3D> {
  const loader = new GLTFLoader();
  loader.register((p) => new VRMLoaderPlugin(p, { autoUpdateHumanBones: true }));
  const gltf = await loader.parseAsync(buf, "");
  const vrm = gltf.userData.vrm as VRM | undefined;
  if (vrm?.humanoid) return vrmAvatar(vrm, name);
  return gltfAvatar(gltf.scene, name);
}

/**
 * An FBX's bytes as an avatar: its bones by their names (MMD's Japanese ones too), its morphs, and its pictures: the
 * ones it names (through `manager`, waited for with `settle`) and, for materials still without one, the best fit of `pics`.
 */
export async function loadFbxAvatar(buf: ArrayBuffer, name: string, pics: Pic[], manager?: LoadingManager, settle?: () => Promise<void>): Promise<Avatar3D> {
  const root = fbxScene(buf, manager);
  await settle?.();
  const dress = await dressModel(root, pics);
  const a = gltfAvatar(root, name);
  const dispose = a.dispose;
  return {
    ...a,
    dress,
    dispose() {
      dispose();
      dress.dispose();
    },
  };
}

function noCull(root: Object3D) {
  // bones move the skin beyond its bounding box: never cut off at the frame's edge
  root.traverse((o) => {
    if ((o as Mesh).isMesh) o.frustumCulled = false;
  });
}

function vrmAvatar(vrm: VRM, name: string): Avatar3D {
  VRMUtils.removeUnnecessaryVertices(vrm.scene);
  VRMUtils.combineSkeletons(vrm.scene);
  VRMUtils.rotateVRM0(vrm);
  noCull(vrm.scene);
  const em = vrm.expressionManager;
  const names = em ? em.expressions.map((e) => e.expressionName) : [];
  // ARKit-named custom expressions, whatever their spelling ("JawOpen", "jaw_open")
  const byKey = new Map(names.map((n) => [key(n), n]));
  const arkit = new Map<string, string>();
  for (const a of ARKIT) {
    const n = byKey.get(key(a));
    if (n) arkit.set(a, n);
  }
  const perfectSync = arkit.size >= 30;
  const has = (n: string) => !!em?.getExpression(n);
  const driver = new HumanoidDriver((n) => vrm.humanoid.getNormalizedBoneNode(n as never), vrm.scene);
  if (vrm.lookAt) vrm.lookAt.target = undefined;
  const set = (n: string, v: number) => {
    if (has(n)) em!.setValue(n, Math.max(0, Math.min(1, v)));
  };
  return {
    kind: "vrm",
    name: (vrm.meta as { name?: string; title?: string } | undefined)?.name || (vrm.meta as { title?: string } | undefined)?.title || name,
    scene: vrm.scene,
    driver,
    perfectSync,
    faces: names,
    update(st, dt, t, o) {
      driver.apply(st, t, o);
      if (em) {
        if (perfectSync) {
          for (const [a, n] of arkit) em.setValue(n, Math.max(0, Math.min(1, st.arkit[a] ?? 0)));
          // the blinks and the mouth as solved (calibrated, with the microphone) over the raw values
          if (arkit.has("eyeBlinkLeft")) em.setValue(arkit.get("eyeBlinkLeft")!, st.blinkL);
          if (arkit.has("eyeBlinkRight")) em.setValue(arkit.get("eyeBlinkRight")!, st.blinkR);
          if (arkit.has("jawOpen")) em.setValue(arkit.get("jawOpen")!, Math.max(st.mouth.open, st.mouth.aa));
        } else {
          if (has("blinkLeft") && has("blinkRight")) {
            set("blinkLeft", st.blinkL);
            set("blinkRight", st.blinkR);
          } else set("blink", Math.max(st.blinkL, st.blinkR));
          for (const m of ["aa", "ih", "ou", "ee", "oh"] as const) set(m, st.mouth[m]);
          for (const e of ["happy", "angry", "sad", "surprised", "relaxed"] as const) set(e, st.emo[e]);
        }
      }
      if (vrm.lookAt) {
        vrm.lookAt.yaw = st.lookX * 22;
        vrm.lookAt.pitch = st.lookY * 16;
      }
      if (o.hair !== false) vrm.update(dt);
      else {
        // no swinging: everything but the spring bones, which stay at rest
        vrm.humanoid.update();
        vrm.lookAt?.update(dt);
        vrm.expressionManager?.update();
        vrm.springBoneManager?.reset();
      }
    },
    bone: (n) => vrm.humanoid.getRawBoneNode(n as never) ?? null,
    restPose() {
      driver.toRest();
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
    },
    springs: vrm.springBoneManager?.joints.size ?? 0,
    dispose() {
      VRMUtils.deepDispose(vrm.scene);
    },
  };
}

/** Morph-target names a glTF model may use for each of our values. */
const MORPH_NAMES: Record<string, string[]> = {
  blinkL: ["blinkleft", "blinkl", "eyeblinkleft", "eyeclosel", "fcleyeclosel", "eyeblinkl", "winkleft", "wink"],
  blinkR: ["blinkright", "blinkr", "eyeblinkright", "eyecloser", "fcleyecloser", "eyeblinkr", "winkright"],
  blink: ["blink", "eyeblink", "eyesclosed", "eyeclose", "fcleyeclose", "blinkboth"],
  aa: ["aa", "a", "vrcvaa", "mtha", "fclmtha", "vowela", "jawopen", "mouthopen"],
  ih: ["ih", "i", "vrcvih", "mthi", "fclmthi", "vowelI".toLowerCase()],
  ou: ["ou", "u", "vrcvou", "mthu", "fclmthu", "vowelu"],
  ee: ["ee", "e", "vrcvee", "mthe", "fclmthe", "vowele"],
  oh: ["oh", "o", "vrcvoh", "mtho", "fclmtho", "vowelo"],
  happy: ["happy", "joy", "smile", "fclalljoy"],
  angry: ["angry", "fclallangry"],
  sad: ["sad", "sorrow", "fclallsorrow"],
  surprised: ["surprised", "surprise", "fclallsurprised"],
  relaxed: ["relaxed", "fun", "fclallfun", "calm"],
  browUp: ["browup", "browsup", "browinnerup"],
  browDown: ["browdown", "browsdown"],
  smile: ["mouthsmile", "smilemouth"],
};

/** MMD's own morph names (Japanese, the same on nearly every model), after the English ones. */
const MMD_MORPHS: Record<string, string[]> = {
  // ウィンク２ / ウィンク２右: a plain shut eye (ウィンク / ウィンク右 shut it smiling)
  blinkL: ["ウィンク2", "ウィンク"],
  blinkR: ["ウィンク2右", "ウィンク右"],
  blink: ["まばたき"],
  aa: ["あ"],
  ih: ["い"],
  ou: ["う"],
  ee: ["え"],
  oh: ["お"],
  happy: ["にこり"],
  angry: ["怒り"],
  sad: ["困る"],
  surprised: ["びっくり"],
  relaxed: ["なごみ"],
  browUp: ["上"],
  browDown: ["下"],
  smile: ["口角上げ"],
};
for (const [k, v] of Object.entries(MMD_MORPHS)) MORPH_NAMES[k] = [...(MORPH_NAMES[k] ?? []), ...v];

/** A glTF-like scene (glTF, FBX) as an avatar: its bones by their names, its morphs by theirs. */
export function gltfAvatar(scene: Object3D, name: string): Avatar3D {
  noCull(scene);
  // made in centimetres (Mixamo from FBX…): to metres, about a person's height
  scene.updateMatrixWorld(true);
  const box = new Box3().setFromObject(scene);
  const height = box.max.y - box.min.y;
  if (height > 0 && (height > 4 || height < 0.4)) scene.scale.multiplyScalar(1.6 / height);
  scene.updateMatrixWorld(true);
  const bones = bonesByName(scene);
  const driver = new HumanoidDriver((n) => bones.get(n), scene);
  const springs = new Springs(scene, driver.nodes());
  let swung = false;
  // the meshes with morph targets, each target found by a plain key of its name (a prefix like "Fcl_" or "blendShape1." dropped)
  const targets = new Map<string, { mesh: Mesh; index: number }[]>();
  const faces = new Set<string>();
  scene.traverse((o) => {
    const m = o as SkinnedMesh;
    if (!m.isMesh || !m.morphTargetDictionary || !m.morphTargetInfluences) return;
    const dict = m.morphTargetDictionary;
    for (const [n, i] of Object.entries(dict)) {
      faces.add(n);
      // ("blendShape1.jawOpen" → "jawOpen"; Blender's copies "あ.001" → "あ", but not beside the "あ" itself: driven twice, it would go twice as far)
      const bare = n.replace(/\.\d{3}$/, "");
      if (bare !== n && bare in dict) continue;
      const k = key(bare.replace(/^.*\./, ""));
      const list = targets.get(k) ?? [];
      list.push({ mesh: m, index: i });
      targets.set(k, list);
    }
  });
  const arkitKeys = ARKIT.filter((a) => targets.has(key(a)));
  const perfectSync = arkitKeys.length >= 30;
  const find = (what: string) => (MORPH_NAMES[what] ?? [what]).map((k) => targets.get(k)).find((x) => !!x) ?? null;
  const slots = Object.fromEntries(Object.keys(MORPH_NAMES).map((k) => [k, find(k)]));
  const put = (list: { mesh: Mesh; index: number }[] | null, v: number) => {
    if (list) for (const x of list) x.mesh.morphTargetInfluences![x.index] = Math.max(0, Math.min(1, v));
  };
  const all = [...targets.values()].flat();
  return {
    kind: "gltf",
    name,
    scene,
    driver,
    perfectSync,
    faces: [...faces],
    update(st, dt, t, o) {
      driver.apply(st, t, o);
      if (o.hair !== false) {
        springs.step(dt);
        swung = true;
      } else if (swung) {
        springs.reset();
        swung = false;
      }
      for (const x of all) x.mesh.morphTargetInfluences![x.index] = 0;
      if (perfectSync) for (const a of arkitKeys) put(targets.get(key(a))!, st.arkit[a] ?? 0);
      if (slots.blinkL && slots.blinkR) {
        put(slots.blinkL, st.blinkL);
        put(slots.blinkR, st.blinkR);
      } else put(slots.blink, Math.max(st.blinkL, st.blinkR));
      if (!perfectSync) {
        for (const m of ["aa", "ih", "ou", "ee", "oh"] as const) put(slots[m], st.mouth[m]);
        for (const e of ["happy", "angry", "sad", "surprised"] as const) put(slots[e], st.emo[e]);
        put(slots.browUp, st.browUp);
        put(slots.browDown, st.browDown);
        put(slots.smile, st.emo.happy * 0.8);
      } else put(targets.get("jawopen") ?? null, Math.max(st.mouth.open, st.arkit.jawOpen ?? 0));
      put(slots.relaxed, st.emo.relaxed);
    },
    bone: (n) => driver.bones.get(n)?.node ?? null,
    restPose() {
      driver.toRest();
      if (swung) springs.reset();
      scene.updateMatrixWorld(true);
    },
    springs: springs.count,
    dispose() {
      scene.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh) {
          m.geometry.dispose();
          for (const mt of Array.isArray(m.material) ? m.material : [m.material]) mt.dispose();
        }
      });
    },
  };
}

/** Where to look at a model from: its head and its height (hips to head). */
export function framingOf(a: Avatar3D): { head: Vector3; size: number } {
  const head = a.driver.headPos() ?? new Box3().setFromObject(a.scene).getCenter(new Vector3());
  return { head: head.clone().add(new Vector3(0, 0.06 * a.driver.scale() * 1.8, 0)), size: a.driver.scale() };
}
