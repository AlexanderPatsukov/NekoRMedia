// A 3D avatar for the Record tab without drawing it here: its model once and its pose at each picture, for the app to
// draw on the graphics card itself (src-tauri/src/capture/pose.rs and avatar3d.rs). Drawing it in WebGL, reading
// every picture back from the GPU and sending it whole took most of the processor time a run with the avatar used.
//
// Messages (little-endian; the first u32 is the kind): 0 forget the model, 1 a geometry, 2 a picture a material uses,
// 3 a picture to draw. The model's parts go once (and again after `reset`); new ones (a thing worn, a dress's picture)
// when they first show up.
import type { AmbientLight, BufferAttribute, BufferGeometry, Camera, DirectionalLight, HemisphereLight, InterleavedBufferAttribute, Material, Mesh, Object3D, Skeleton, SkinnedMesh, Texture } from "three";
import { Vector3, Vector4 } from "three";

/** Numbers a material has (pose::MATERIAL_WORDS) and pictures (pose::MATERIAL_PICTURES). */
const WORDS = 36;
const PICS = 8;
/** The largest side of a picture sent (larger ones are made smaller: the avatar fills part of a frame at most). */
const MAX_SIDE = 2048;

type Attr = BufferAttribute | InterleavedBufferAttribute;

/** A growing buffer of little-endian numbers. */
class Out {
  buf = new ArrayBuffer(1 << 16);
  dv = new DataView(this.buf);
  at = 0;
  private room(n: number) {
    if (this.at + n <= this.buf.byteLength) return;
    let size = this.buf.byteLength * 2;
    while (size < this.at + n) size *= 2;
    const b = new ArrayBuffer(size);
    new Uint8Array(b).set(new Uint8Array(this.buf, 0, this.at));
    this.buf = b;
    this.dv = new DataView(b);
  }
  u(v: number) {
    this.room(4);
    this.dv.setUint32(this.at, v >>> 0, true);
    this.at += 4;
  }
  f(v: number) {
    this.room(4);
    this.dv.setFloat32(this.at, v, true);
    this.at += 4;
  }
  fs(a: ArrayLike<number>) {
    this.room(a.length * 4);
    for (let i = 0; i < a.length; i++) this.dv.setFloat32(this.at + i * 4, a[i], true);
    this.at += a.length * 4;
  }
  bytes(a: Uint8Array | Uint8ClampedArray) {
    this.room(a.length);
    new Uint8Array(this.buf, this.at, a.length).set(a);
    this.at += a.length;
  }
  done(): ArrayBuffer {
    return this.buf.slice(0, this.at);
  }
}

/** An attribute's values, `n` a point (fewer: zeros; more: dropped; `fill` for a 4th one it lacks). */
function values(a: Attr, n: number, fill = 0): Float32Array {
  const out = new Float32Array(a.count * n);
  const k = Math.min(n, a.itemSize);
  for (let i = 0; i < a.count; i++) {
    const o = i * n;
    if (k > 0) out[o] = a.getX(i);
    if (k > 1) out[o + 1] = a.getY(i);
    if (k > 2) out[o + 2] = a.getZ(i);
    if (k > 3) out[o + 3] = a.getW(i);
    else if (n > 3) out[o + 3] = fill;
  }
  return out;
}

const wrapOf = (w: number) => (w === 1001 ? 1 : w === 1002 ? 2 : 0);

/** A texture's picture as RGBA (its first row where v = 0, as WebGL takes it), at most MAX_SIDE a side; null while it
 * has none yet (still loading) or one this cannot read. */
function pixels(t: Texture): { w: number; h: number; px: Uint8Array | Uint8ClampedArray } | null {
  const img = t.image as
    | (CanvasImageSource & { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean })
    | { data: ArrayBufferView; width: number; height: number }
    | null
    | undefined;
  if (!img) return null;
  let w: number, h: number, px: Uint8Array | Uint8ClampedArray;
  if ("data" in img && img.data) {
    // a DataTexture: RGBA bytes only
    if (!(img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) || t.format !== 1023 || img.data.length !== img.width * img.height * 4) return null;
    (w = img.width), (h = img.height), (px = img.data);
  } else {
    const src = img as CanvasImageSource & { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean };
    if (src instanceof HTMLImageElement && (!src.complete || !src.naturalWidth)) return null;
    const w0 = src.naturalWidth || (src as { videoWidth?: number }).videoWidth || src.width || 0;
    const h0 = src.naturalHeight || (src as { videoHeight?: number }).videoHeight || src.height || 0;
    if (!w0 || !h0) return null;
    const k = Math.min(1, MAX_SIDE / Math.max(w0, h0));
    w = Math.max(1, Math.round(w0 * k));
    h = Math.max(1, Math.round(h0 * k));
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    try {
      g.drawImage(src, 0, 0, w, h);
      px = g.getImageData(0, 0, w, h, { colorSpace: "srgb" }).data;
    } catch {
      return null;
    }
  }
  if (t.flipY && !("data" in img && img.data)) {
    // WebGL puts such a picture's last row where v = 0
    const row = w * 4;
    const f = new Uint8Array(px.length);
    for (let y = 0; y < h; y++) f.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    px = f;
  }
  return { w, h, px };
}

export interface PoseLights {
  hemi: HemisphereLight;
  key: DirectionalLight;
  amb: AmbientLight;
}

type Uniforms = Record<string, { value: unknown } | undefined>;

export class PoseSender {
  private geoIds = new WeakMap<BufferGeometry, number>();
  private texIds = new Map<string, number>();
  private nextId = 1;
  private sent = new Set<number>();
  private model: Object3D | null = null;
  private v = new Vector3();
  private v2 = new Vector3();
  private v4 = new Vector4();

  /** Everything sent again from the next picture on (a new connection). */
  reset() {
    this.model = null;
  }

  private forget(): ArrayBuffer {
    this.sent.clear();
    const o = new Out();
    o.u(0);
    return o.done();
  }

  /** The message that forgets the model (the avatar is gone, or is a 2D one). */
  forgetMessage(): ArrayBuffer {
    this.model = null;
    return this.forget();
  }

  private geoId(g: BufferGeometry) {
    let id = this.geoIds.get(g);
    if (!id) this.geoIds.set(g, (id = this.nextId++));
    return id;
  }

  private geometry(id: number, g: BufferGeometry): ArrayBuffer | null {
    const pos = g.attributes.position as Attr | undefined;
    if (!pos || !pos.count) return null;
    const n = pos.count;
    const nor = g.attributes.normal as Attr | undefined;
    const uv = g.attributes.uv as Attr | undefined;
    const si = g.attributes.skinIndex as Attr | undefined;
    const sw = g.attributes.skinWeight as Attr | undefined;
    const col = g.attributes.color as Attr | undefined;
    const mp = (g.morphAttributes.position ?? []) as Attr[];
    const mn = (g.morphAttributes.normal ?? []) as Attr[];
    const morphs = mp.length;
    const morphNormals = morphs > 0 && mn.length === morphs && !!nor;
    const flags = (nor?.count === n ? 1 : 0) | (uv?.count === n ? 2 : 0) | (si?.count === n && sw?.count === n ? 4 : 0) | (col?.count === n ? 8 : 0);
    const index = g.index;
    const o = new Out();
    o.u(1);
    o.u(id);
    o.u(n);
    o.u(index ? index.count : 0);
    o.u(flags);
    o.u(morphs);
    o.u(morphNormals ? 1 : 0);
    const base = values(pos, 3);
    o.fs(base);
    const baseN = flags & 1 ? values(nor!, 3) : null;
    if (baseN) o.fs(baseN);
    if (flags & 2) o.fs(values(uv!, 2));
    if (flags & 4) {
      const j = values(si!, 4);
      for (let i = 0; i < j.length; i++) o.u(j[i]);
      o.fs(values(sw!, 4));
    }
    if (flags & 8) o.fs(values(col!, 4, 1));
    if (index) for (let i = 0; i < index.count; i++) o.u(index.getX(i));
    // the moves of each morph target (three.js keeps a glTF's as moves already; others are where the points go)
    const rel = g.morphTargetsRelative;
    const moves = (list: Attr[], b: Float32Array) => {
      for (const a of list) {
        const m = values(a, 3);
        if (m.length !== b.length) o.fs(new Float32Array(b.length));
        else {
          if (!rel) for (let i = 0; i < m.length; i++) m[i] -= b[i];
          o.fs(m);
        }
      }
    };
    moves(mp, base);
    if (morphNormals) moves(mn, baseN!);
    return o.done();
  }

  /** The picture's id (0: none yet), sending it first when it is new. */
  private texture(t: Texture | null | undefined, msgs: ArrayBuffer[]): number {
    if (!t || !(t as Texture).isTexture) return 0;
    const key = `${t.uuid}:${t.version}`;
    let id = this.texIds.get(key);
    if (id && this.sent.has(id)) return id;
    const p = pixels(t);
    if (!p) return 0;
    if (!id) this.texIds.set(key, (id = this.nextId++));
    const o = new Out();
    o.u(2);
    o.u(id);
    o.u(p.w);
    o.u(p.h);
    o.u(t.colorSpace === "srgb" ? 1 : 0);
    o.u(wrapOf(t.wrapS));
    o.u(wrapOf(t.wrapT));
    o.bytes(p.px);
    msgs.push(o.done());
    this.sent.add(id);
    return id;
  }

  private material(m: Material, o: Out, msgs: ArrayBuffer[]) {
    const w = new Float32Array(WORDS);
    const bits = new Uint32Array(w.buffer);
    const x = m as Material & Record<string, unknown>;
    const u = (x.uniforms ?? {}) as Uniforms;
    const val = <T>(k: string) => u[k]?.value as T | undefined;
    const color = (at: number, c: { r: number; g: number; b: number } | undefined, k = 1) => {
      if (!c) return;
      w[at] = c.r * k;
      w[at + 1] = c.g * k;
      w[at + 2] = c.b * k;
    };
    const mtoon = !!x.isMToonMaterial;
    const kind = mtoon ? 1 : x.isMeshBasicMaterial ? 2 : x.isMeshToonMaterial ? 3 : 0;
    const flags =
      (m.transparent ? 1 : 0) |
      (m.depthWrite ? 2 : 0) |
      (m.depthTest ? 4 : 0) |
      (mtoon && x.isOutline ? 8 : 0) |
      (mtoon && x.isOutline && x.outlineWidthMode === "screenCoordinates" ? 16 : 0) |
      (m.vertexColors ? 32 : 0) |
      (mtoon && x.v0CompatShade ? 64 : 0);
    bits[0] = kind;
    bits[1] = flags;
    bits[2] = m.side;
    w[3] = w[4] = w[5] = 1;
    w[6] = m.opacity;
    w[13] = m.alphaTest;
    const pics: (Texture | null | undefined)[] = new Array(PICS).fill(null);
    if (mtoon) {
      color(3, val("litFactor"));
      w[6] = val<number>("opacity") ?? m.opacity;
      color(7, val("shadeColorFactor"));
      w[10] = val<number>("shadingShiftFactor") ?? 0;
      w[11] = val<number>("shadingToonyFactor") ?? 0.9;
      w[12] = val<number>("shadingShiftTextureScale") ?? 1;
      color(14, val("parametricRimColorFactor"));
      w[17] = val<number>("parametricRimLiftFactor") ?? 0;
      w[18] = val<number>("parametricRimFresnelPowerFactor") ?? 5;
      w[19] = val<number>("rimLightingMixFactor") ?? 1;
      color(20, val("matcapFactor"));
      color(23, val("emissive"), val<number>("emissiveIntensity") ?? 1);
      color(26, val("outlineColorFactor"));
      w[29] = val<number>("outlineWidthFactor") ?? 0;
      w[30] = val<number>("outlineLightingMixFactor") ?? 1;
      w[31] = val<number>("uvAnimationScrollXOffset") ?? 0;
      w[32] = val<number>("uvAnimationScrollYOffset") ?? 0;
      w[33] = val<number>("uvAnimationRotationPhase") ?? 0;
      const names = ["map", "shadeMultiplyTexture", "shadingShiftTexture", "rimMultiplyTexture", "matcapTexture", "emissiveMap", "outlineWidthMultiplyTexture", "uvAnimationMaskTexture"];
      names.forEach((k, i) => (pics[i] = val<Texture | null>(k)));
    } else {
      color(3, x.color as { r: number; g: number; b: number } | undefined);
      w[7] = (x.roughness as number | undefined) ?? 1;
      w[8] = (x.metalness as number | undefined) ?? 0;
      if (kind !== 2) color(23, x.emissive as { r: number; g: number; b: number } | undefined, (x.emissiveIntensity as number | undefined) ?? 1);
      pics[0] = x.map as Texture | null;
      if (kind !== 2) pics[5] = x.emissiveMap as Texture | null;
    }
    bits[35] = m.id;
    o.fs(w);
    for (const t of pics) {
      const id = this.texture(t, msgs);
      o.u(id);
      if (id && t) {
        if (t.matrixAutoUpdate) t.updateMatrix();
        const e = t.matrix.elements;
        o.fs([e[0], e[1], e[3], e[4], e[6], e[7]]);
      } else o.fs([1, 0, 0, 1, 0, 0]);
    }
  }

  /**
   * The messages for one picture of `model` (in `scene`, seen by `cam`, `w`×`h`, over `bg`: sRGB 0…255, null:
   * transparent): the model's new parts first, then the picture's pose.
   */
  frame(scene: Object3D, model: Object3D, cam: Camera, lights: PoseLights, w: number, h: number, bg: [number, number, number] | null): ArrayBuffer[] {
    const msgs: ArrayBuffer[] = [];
    if (this.model !== model) {
      msgs.push(this.forget());
      this.model = model;
    }
    scene.updateMatrixWorld();
    cam.updateMatrixWorld();
    const meshes: Mesh[] = [];
    scene.traverseVisible((o) => {
      const m = o as Mesh;
      if (m.isMesh && m.geometry?.attributes.position) meshes.push(m);
    });
    // the model's parts not sent yet
    for (const m of meshes) {
      const id = this.geoId(m.geometry);
      if (this.sent.has(id)) continue;
      const g = this.geometry(id, m.geometry);
      if (g) msgs.push(g);
      this.sent.add(id);
    }
    const o = new Out();
    o.u(3);
    o.u(w);
    o.u(h);
    o.u(bg ? 1 : 0);
    o.fs(bg ? [bg[0] / 255, bg[1] / 255, bg[2] / 255] : [0, 0, 0]);
    o.fs(cam.matrixWorldInverse.elements);
    o.fs(cam.projectionMatrix.elements);
    const { hemi, key, amb } = lights;
    const lit = (c: { r: number; g: number; b: number }, k: number) => o.fs([c.r * k, c.g * k, c.b * k]);
    lit(key.color, key.visible ? key.intensity : 0);
    this.v.setFromMatrixPosition(key.matrixWorld).sub(this.v2.setFromMatrixPosition(key.target.matrixWorld));
    o.fs([this.v.x, this.v.y, this.v.z]);
    lit(amb.color, amb.visible ? amb.intensity : 0);
    lit(hemi.color, hemi.visible ? hemi.intensity : 0);
    lit(hemi.groundColor, hemi.visible ? hemi.intensity : 0);
    this.v.setFromMatrixPosition(hemi.matrixWorld);
    o.fs([this.v.x, this.v.y, this.v.z]);
    // the skeletons, each once (its bones as they are now)
    const skels: Skeleton[] = [];
    const skelOf = new Map<Skeleton, number>();
    for (const m of meshes) {
      const s = (m as SkinnedMesh).isSkinnedMesh ? (m as SkinnedMesh).skeleton : null;
      if (s && !skelOf.has(s)) {
        skelOf.set(s, skels.length);
        skels.push(s);
      }
    }
    o.u(skels.length);
    for (const s of skels) {
      s.update();
      o.u(s.bones.length);
      o.fs(s.boneMatrices!.subarray(0, s.bones.length * 16));
    }
    // the materials shown, each once
    const mats: Material[] = [];
    const matOf = new Map<Material, number>();
    const parts: [number, number, number][][] = [];
    for (const m of meshes) {
      const g = m.geometry;
      const total = g.index ? g.index.count : g.attributes.position.count;
      const list: [number, number, number][] = [];
      const use = (mt: Material | undefined, start: number, count: number) => {
        if (!mt || !mt.visible) return;
        const s = Math.max(start, g.drawRange.start);
        const e = Math.min(start + count, g.drawRange.start + g.drawRange.count, total);
        if (e <= s) return;
        let i = matOf.get(mt);
        if (i === undefined) {
          matOf.set(mt, (i = mats.length));
          mats.push(mt);
        }
        list.push([s, e - s, i]);
      };
      if (Array.isArray(m.material)) for (const gr of g.groups) use(m.material[gr.materialIndex ?? 0], gr.start, gr.count);
      else use(m.material, 0, total);
      parts.push(list);
    }
    o.u(mats.length);
    for (const mt of mats) this.material(mt, o, msgs);
    o.u(meshes.length);
    const viewProj = cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse);
    meshes.forEach((m, i) => {
      const sk = m as SkinnedMesh;
      const skinned = !!sk.isSkinnedMesh && skelOf.has(sk.skeleton);
      o.u(this.geoId(m.geometry));
      o.u(skinned ? skelOf.get(sk.skeleton)! + 1 : 0);
      o.fs(m.matrixWorld.elements);
      const id16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      o.fs(skinned ? sk.bindMatrix.elements : id16);
      o.fs(skinned ? sk.bindMatrixInverse.elements : id16);
      // how far it is, as three.js sorts by (its bounding sphere's middle, projected)
      const g = m.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      if (sk.isSkinnedMesh && !sk.boundingSphere) sk.computeBoundingSphere();
      const c = (sk.isSkinnedMesh && sk.boundingSphere ? sk.boundingSphere : g.boundingSphere)!.center;
      this.v4.set(c.x, c.y, c.z, 1).applyMatrix4(m.matrixWorld).applyMatrix4(viewProj);
      o.f(m.renderOrder);
      o.f(this.v4.z);
      o.u(m.id);
      const inf = m.morphTargetInfluences ?? [];
      o.u(inf.length);
      o.fs(inf);
      o.u(parts[i].length);
      for (const [s, n, k] of parts[i]) {
        o.u(s);
        o.u(n);
        o.u(k);
      }
    });
    msgs.push(o.done());
    return msgs;
  }
}
