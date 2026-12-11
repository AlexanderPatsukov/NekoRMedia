// A binary FBX 7.4 writer for the export scene (see rigexport.ts): objects as models (the mesh's own model holds its
// geometry), bones as limb nodes, skins as clusters with their bind frames, shape keys as blend shapes, materials by
// their colours, and the timeline clip as an animation stack of curves (rotations as XYZ Euler degrees, shape keys as
// "DeformPercent"). Y is up and one unit is a metre. Arrays are written uncompressed.
import * as THREE from "three";
import { triangulate } from "./mesh";
import type { ExportMesh, Prepared } from "./rigexport";

// ------------------------------------------------------------ the node tree and its bytes

type Prop =
  | { t: "C"; v: boolean }
  | { t: "I"; v: number }
  | { t: "D"; v: number }
  | { t: "L"; v: number | bigint }
  | { t: "S"; v: string }
  | { t: "i" | "d" | "l" | "f"; v: ArrayLike<number> };
interface FNode {
  name: string;
  props: Prop[];
  kids: FNode[];
}

const C = (v: boolean): Prop => ({ t: "C", v });
const I = (v: number): Prop => ({ t: "I", v });
const D = (v: number): Prop => ({ t: "D", v });
const L = (v: number | bigint): Prop => ({ t: "L", v });
const S = (v: string): Prop => ({ t: "S", v });
const AI = (v: ArrayLike<number>): Prop => ({ t: "i", v });
const AD = (v: ArrayLike<number>): Prop => ({ t: "d", v });
const AL = (v: ArrayLike<number>): Prop => ({ t: "l", v });
const AF = (v: ArrayLike<number>): Prop => ({ t: "f", v });

/** A node; plain values become props (whole numbers are int32 unless `D` is used, text is a string). */
function n(name: string, props: (Prop | string | number)[] = [], kids: FNode[] = []): FNode {
  return { name, props: props.map((p) => (typeof p === "string" ? S(p) : typeof p === "number" ? I(p) : p)), kids };
}

class Out {
  buf = new Uint8Array(1 << 16);
  dv = new DataView(this.buf.buffer);
  pos = 0;
  need(k: number) {
    if (this.pos + k <= this.buf.length) return;
    let len = this.buf.length * 2;
    while (len < this.pos + k) len *= 2;
    const nb = new Uint8Array(len);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
    this.dv = new DataView(nb.buffer);
  }
  u8(x: number) {
    this.need(1);
    this.dv.setUint8(this.pos, x);
    this.pos += 1;
  }
  u32(x: number) {
    this.need(4);
    this.dv.setUint32(this.pos, x, true);
    this.pos += 4;
  }
  bytes(b: Uint8Array) {
    this.need(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }
}

const enc = new TextEncoder();

function writeProp(o: Out, p: Prop) {
  o.u8(p.t.charCodeAt(0));
  switch (p.t) {
    case "C":
      o.u8(p.v ? 1 : 0);
      return;
    case "I":
      o.need(4), o.dv.setInt32(o.pos, p.v, true), (o.pos += 4);
      return;
    case "D":
      o.need(8), o.dv.setFloat64(o.pos, p.v, true), (o.pos += 8);
      return;
    case "L":
      o.need(8), o.dv.setBigInt64(o.pos, BigInt(p.v), true), (o.pos += 8);
      return;
    case "S": {
      // "Name\x00\x01Class" pairs are written as they are
      const b = enc.encode(p.v);
      o.u32(b.length);
      o.bytes(b);
      return;
    }
    default: {
      const a = p.v;
      const size = p.t === "i" || p.t === "f" ? 4 : 8;
      o.u32(a.length);
      o.u32(0);
      o.u32(a.length * size);
      o.need(a.length * size);
      for (let i = 0; i < a.length; i++, o.pos += size) {
        if (p.t === "i") o.dv.setInt32(o.pos, a[i], true);
        else if (p.t === "f") o.dv.setFloat32(o.pos, a[i], true);
        else if (p.t === "d") o.dv.setFloat64(o.pos, a[i], true);
        else o.dv.setBigInt64(o.pos, BigInt(Math.round(a[i])), true);
      }
    }
  }
}

function writeNode(o: Out, nd: FNode) {
  const start = o.pos;
  o.u32(0);
  o.u32(nd.props.length);
  o.u32(0);
  const name = enc.encode(nd.name);
  o.u8(name.length);
  o.bytes(name);
  const p0 = o.pos;
  for (const p of nd.props) writeProp(o, p);
  const plen = o.pos - p0;
  for (const k of nd.kids) writeNode(o, k);
  // a list of children (or a node with nothing at all) ends with an empty record
  if (nd.kids.length || !nd.props.length) o.bytes(new Uint8Array(13));
  o.dv.setUint32(start, o.pos, true);
  o.dv.setUint32(start + 8, plen, true);
}

const FOOT_ID = [0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e];
const FOOT_END = [0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b];

function encodeFbx(top: FNode[]): Uint8Array {
  const o = new Out();
  o.bytes(enc.encode("Kaydara FBX Binary  "));
  o.bytes(new Uint8Array([0x00, 0x1a, 0x00]));
  o.u32(7400);
  for (const nd of top) writeNode(o, nd);
  o.bytes(new Uint8Array(13));
  o.bytes(new Uint8Array(FOOT_ID));
  o.bytes(new Uint8Array(4));
  const pad = ((o.pos + 15) & ~15) - o.pos;
  o.bytes(new Uint8Array(pad || 16));
  o.u32(7400);
  o.bytes(new Uint8Array(120));
  o.bytes(new Uint8Array(FOOT_END));
  return o.buf.slice(0, o.pos);
}

// ------------------------------------------------------------ properties

/** A "P" record of a Properties70 block. */
function P(name: string, type: string, type2: string, flags: string, ...vals: Prop[]): FNode {
  return n("P", [name, type, type2, flags, ...vals]);
}
const P3 = (name: string, type: string, type2: string, flags: string, v: ArrayLike<number>) => P(name, type, type2, flags, D(v[0]), D(v[1]), D(v[2]));
const KTIME = 46186158000;
const ktime = (sec: number) => BigInt(Math.round(sec * KTIME));

/** Euler XYZ (FBX: X first, then Y, then Z), in degrees, near `prev` so turns keep counting. */
function eulerDeg(q: THREE.Quaternion, prev?: number[]): number[] {
  const e = new THREE.Euler().setFromQuaternion(q, "ZYX");
  const v = [e.x, e.y, e.z].map((x) => (x * 180) / Math.PI);
  if (prev) for (let i = 0; i < 3; i++) v[i] += Math.round((prev[i] - v[i]) / 360) * 360;
  return v;
}

const colorOf = (c: THREE.Color | undefined) => (c ? [c.r, c.g, c.b] : [0.8, 0.8, 0.8]);

// ------------------------------------------------------------ the scene

export function writeFbx(prep: Prepared, title = "Scene"): Uint8Array {
  const { scene, clips, meshes } = prep;
  scene.updateMatrixWorld(true);
  let next = 1_000_000;
  const id = () => next++;
  const objects: FNode[] = [];
  const links: FNode[] = [];
  const counts = new Map<string, number>();
  const count = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  const OO = (child: number, parent: number) => links.push(n("C", ["OO", L(child), L(parent)]));
  const OP = (child: number, parent: number, prop: string) => links.push(n("C", ["OP", L(child), L(parent), prop]));

  const byNode = new Map<THREE.Object3D, ExportMesh>();
  for (const m of meshes) byNode.set(m.node, m);
  /** three.js node → FBX model id (a group and its own mesh share one model) */
  const modelOf = new Map<THREE.Object3D, number>();
  const boneModel = new Map<THREE.Bone, number>();
  const mats = new Map<THREE.Material, number>();
  const poseNodes: FNode[] = [];
  const channels = new Map<string, number>();

  const model = (name: string, kind: "Mesh" | "LimbNode" | "Null", node: THREE.Object3D): number => {
    const mid = id();
    const rot = eulerDeg(node.quaternion);
    objects.push(
      n("Model", [L(mid), `${name}\x00\x01Model`, kind], [
        n("Version", [232]),
        n("Properties70", [], [
          P("RotationActive", "bool", "", "", I(1)),
          P("InheritType", "enum", "", "", I(1)),
          P("ScalingMax", "Vector3D", "Vector", "", D(0), D(0), D(0)),
          P("DefaultAttributeIndex", "int", "Integer", "", I(0)),
          P3("Lcl Translation", "Lcl Translation", "", "A", node.position.toArray()),
          P3("Lcl Rotation", "Lcl Rotation", "", "A", rot),
          P3("Lcl Scaling", "Lcl Scaling", "", "A", node.scale.toArray()),
        ]),
        n("Shading", [C(true)]),
        n("Culling", ["CullingOff"]),
      ]),
    );
    count("Model");
    if (kind === "LimbNode" || kind === "Null") {
      const aid = id();
      objects.push(
        n("NodeAttribute", [L(aid), `${name}\x00\x01NodeAttribute`, kind], kind === "LimbNode" ? [n("Properties70", [], [P("Size", "double", "Number", "", D(1))]), n("TypeFlags", ["Skeleton"])] : [n("TypeFlags", ["Null"])]),
      );
      count("NodeAttribute");
      OO(aid, mid);
    }
    modelOf.set(node, mid);
    return mid;
  };

  const material = (m: THREE.Material): number => {
    let mid = mats.get(m);
    if (mid) return mid;
    mid = id();
    const pm = m as THREE.MeshPhysicalMaterial;
    const em = colorOf(pm.emissive).map((x) => x * (pm.emissiveIntensity ?? 1));
    objects.push(
      n("Material", [L(mid), `${m.name || `Material${mats.size + 1}`}\x00\x01Material`, ""], [
        n("Version", [102]),
        n("ShadingModel", ["phong"]),
        n("MultiLayer", [0]),
        n("Properties70", [], [
          P3("DiffuseColor", "Color", "", "A", colorOf(pm.color)),
          P("DiffuseFactor", "Number", "", "A", D(1)),
          P3("EmissiveColor", "Color", "", "A", em),
          P("EmissiveFactor", "Number", "", "A", D(1)),
          P("Opacity", "Number", "", "A", D(pm.opacity ?? 1)),
          P("TransparencyFactor", "Number", "", "A", D(1 - (pm.opacity ?? 1))),
          P("Shininess", "Number", "", "A", D(Math.max(2, (1 - (pm.roughness ?? 0.5)) * 100))),
          P("ReflectionFactor", "Number", "", "A", D(pm.metalness ?? 0)),
        ]),
      ]),
    );
    count("Material");
    mats.set(m, mid);
    return mid;
  };

  /** The geometry of an exported mesh: polygons as they are, normals and UVs per polygon corner. */
  const geometry = (em: ExportMesh, mid: number, meshName: string) => {
    const m = em.fin;
    const tr = triangulate(m, em.o.smooth ?? 0);
    const idx: number[] = [];
    const nrm: number[] = [];
    const uv: number[] = [];
    let t0 = 0;
    for (let fi = 0; fi < m.f.length; fi++) {
      const f = m.f[fi];
      if (f.length < 3) continue;
      const nn = f.length;
      for (let k = 0; k < nn; k++) {
        idx.push(k === nn - 1 ? ~f[k] : f[k]);
        // the triangle corner standing for this polygon corner (the fan of triangulate)
        const c = k === 0 ? t0 * 3 : k === nn - 1 ? (t0 + nn - 3) * 3 + 2 : (t0 + k - 1) * 3 + 1;
        nrm.push(tr.nrm[c * 3], tr.nrm[c * 3 + 1], tr.nrm[c * 3 + 2]);
        const fu = m.uv?.[fi];
        uv.push(fu?.[k * 2] ?? 0, fu?.[k * 2 + 1] ?? 0);
      }
      t0 += nn - 2;
    }
    const gid = id();
    const layers: FNode[] = [n("LayerElement", [], [n("Type", ["LayerElementNormal"]), n("TypedIndex", [0])])];
    const kids: FNode[] = [
      n("Vertices", [AD(m.v)]),
      n("PolygonVertexIndex", [AI(idx)]),
      n("GeometryVersion", [124]),
      n("LayerElementNormal", [0], [n("Version", [101]), n("Name", [""]), n("MappingInformationType", ["ByPolygonVertex"]), n("ReferenceInformationType", ["Direct"]), n("Normals", [AD(nrm)])]),
    ];
    if (m.uv) {
      kids.push(n("LayerElementUV", [0], [n("Version", [101]), n("Name", ["UVMap"]), n("MappingInformationType", ["ByPolygonVertex"]), n("ReferenceInformationType", ["IndexToDirect"]), n("UV", [AD(uv)]), n("UVIndex", [AI(uv.map((_, i) => i).filter((i) => i % 2 === 0).map((i) => i / 2))])]));
      layers.push(n("LayerElement", [], [n("Type", ["LayerElementUV"]), n("TypedIndex", [0])]));
    }
    kids.push(n("LayerElementMaterial", [0], [n("Version", [101]), n("Name", [""]), n("MappingInformationType", ["AllSame"]), n("ReferenceInformationType", ["IndexToDirect"]), n("Materials", [AI([0])])]));
    layers.push(n("LayerElement", [], [n("Type", ["LayerElementMaterial"]), n("TypedIndex", [0])]));
    kids.push(n("Layer", [0], [n("Version", [100]), ...layers]));
    objects.push(n("Geometry", [L(gid), `${meshName}\x00\x01Geometry`, "Mesh"], kids));
    count("Geometry");
    OO(gid, mid);
    // shape keys: one channel each, its shape holding the moved vertices
    if (em.morphs.length) {
      const bs = id();
      objects.push(n("Deformer", [L(bs), `${meshName}\x00\x01Deformer`, "BlendShape"], [n("Version", [100])]));
      count("Deformer");
      OO(bs, gid);
      em.morphs.forEach((k, i) => {
        const ch = id();
        const sh = id();
        const ind: number[] = [];
        const off: number[] = [];
        for (let v = 0; v < k.off.length / 3; v++) {
          const x = k.off[v * 3],
            y = k.off[v * 3 + 1],
            z = k.off[v * 3 + 2];
          if (Math.abs(x) + Math.abs(y) + Math.abs(z) < 1e-9) continue;
          ind.push(v);
          off.push(x, y, z);
        }
        if (!ind.length) ind.push(0), off.push(0, 0, 0);
        const val = (em.node.morphTargetInfluences?.[i] ?? 0) * 100;
        objects.push(n("Deformer", [L(ch), `${k.name}\x00\x01SubDeformer`, "BlendShapeChannel"], [n("Version", [100]), n("DeformPercent", [D(val)]), n("FullWeights", [AD([100])])]));
        objects.push(n("Geometry", [L(sh), `${k.name}\x00\x01Geometry`, "Shape"], [n("Version", [100]), n("Indexes", [AI(ind)]), n("Vertices", [AD(off)]), n("Normals", [AD(new Array(off.length).fill(0))])]));
        count("Deformer");
        count("Geometry");
        OO(ch, bs);
        OO(sh, ch);
        channels.set(`${em.node.name}|${k.name}`, ch);
      });
    }
    return gid;
  };

  const skins: { em: ExportMesh; gid: number; mid: number }[] = [];

  const walk = (node: THREE.Object3D, parent: number) => {
    if ((node as THREE.Bone).isBone) {
      const mid = model(node.name, "LimbNode", node);
      boneModel.set(node as THREE.Bone, mid);
      OO(mid, parent);
      for (const c of node.children) walk(c, mid);
      return;
    }
    const em = byNode.get(node);
    if ((node as THREE.Mesh).isMesh && !em) {
      // a mesh with no scene object behind it (particles, hair): its triangles as they are
      const g = (node as THREE.Mesh).geometry;
      const pos = g.attributes.position;
      if (!pos || !node.visible) return;
      const v: number[] = [];
      for (let i = 0; i < pos.count; i++) v.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      const ix = g.index ? Array.from(g.index.array) : [...Array(pos.count).keys()];
      const f: number[][] = [];
      for (let i = 0; i + 2 < ix.length; i += 3) f.push([ix[i], ix[i + 1], ix[i + 2]]);
      const mid = model(node.name || "Mesh", "Mesh", node);
      OO(mid, parent);
      geometry({ o: { smooth: 180 } as never, node: node as THREE.Mesh, fin: { v, f }, morphs: [] }, mid, node.name || "Mesh");
      const mt = (node as THREE.Mesh).material;
      OO(material(Array.isArray(mt) ? mt[0] : mt), mid);
      return;
    }
    if (!(node as THREE.Group).isGroup || !node.userData.id) {
      for (const c of node.children) walk(c, parent);
      return;
    }
    // an object: its own mesh (at the group's origin) goes into the same model
    const own = node.children.find((c) => (c as THREE.Mesh).isMesh && c.userData.id === node.userData.id && byNode.has(c)) as THREE.Mesh | undefined;
    const mid = model(node.name, own ? "Mesh" : "Null", node);
    OO(mid, parent);
    if (own) {
      const ex = byNode.get(own)!;
      modelOf.set(own, mid);
      const gid = geometry(ex, mid, own.name);
      const mt = own.material;
      OO(material(Array.isArray(mt) ? mt[0] : mt), mid);
      if (ex.skin) skins.push({ em: ex, gid, mid });
    }
    for (const c of node.children) if (c !== own) walk(c, mid);
  };
  for (const c of scene.children) walk(c, 0);

  // ---- skins: a cluster per bone, with the frames the mesh was bound in
  for (const { em, gid, mid } of skins) {
    const sm = em.node as THREE.SkinnedMesh;
    const sk = id();
    objects.push(n("Deformer", [L(sk), `${em.node.name}\x00\x01Deformer`, "Skin"], [n("Version", [101]), n("Link_DeformAcuracy", [D(50)])]));
    count("Deformer");
    OO(sk, gid);
    const bind = sm.bindMatrix.clone();
    poseNodes.push(n("PoseNode", [], [n("Node", [L(mid)]), n("Matrix", [AD(bind.elements)])]));
    const skel = sm.skeleton;
    em.skin!.bones.forEach((bone, bi) => {
      const ind: number[] = [];
      const wt: number[] = [];
      em.skin!.per.forEach((list, v) => {
        for (const [i, k] of list) if (i === bi && k > 0) ind.push(v), wt.push(k);
      });
      const link = skel.boneInverses[skel.bones.indexOf(bone)].clone().invert();
      const cl = id();
      objects.push(
        n("Deformer", [L(cl), `${bone.name}\x00\x01SubDeformer`, "Cluster"], [
          n("Version", [100]),
          n("UserData", ["", ""]),
          n("Indexes", [AI(ind)]),
          n("Weights", [AD(wt)]),
          n("Transform", [AD(link.clone().invert().multiply(bind).elements)]),
          n("TransformLink", [AD(link.elements)]),
        ]),
      );
      count("Deformer");
      OO(cl, sk);
      const bm = boneModel.get(bone);
      if (bm) OO(bm, cl);
      if (bm && !poseNodes.some((p) => p.kids[0].props[0].v === bm)) poseNodes.push(n("PoseNode", [], [n("Node", [L(bm)]), n("Matrix", [AD(link.elements)])]));
    });
  }
  if (poseNodes.length) {
    objects.push(n("Pose", [L(id()), "BindPose\x00\x01Pose", "BindPose"], [n("Type", ["BindPose"]), n("Version", [100]), n("NbPoseNodes", [poseNodes.length]), ...poseNodes]));
    count("Pose");
  }

  // ---- the animation
  const clip = clips[0];
  let stop = 0n;
  if (clip) {
    const stack = id();
    const layer = id();
    stop = ktime(clip.duration);
    objects.push(
      n("AnimationStack", [L(stack), `${clip.name}\x00\x01AnimStack`, ""], [
        n("Properties70", [], [P("LocalStop", "KTime", "Time", "", L(stop)), P("ReferenceStop", "KTime", "Time", "", L(stop))]),
      ]),
    );
    objects.push(n("AnimationLayer", [L(layer), "BaseLayer\x00\x01AnimLayer", ""], []));
    count("AnimationStack");
    count("AnimationLayer");
    OO(layer, stack);
    const byName = new Map<string, THREE.Object3D>();
    scene.traverse((x) => x.name && !byName.has(x.name) && byName.set(x.name, x));
    const curveNode = (target: number, prop: string, chans: [string, number[]][], times: number[]) => {
      const cn = id();
      objects.push(n("AnimationCurveNode", [L(cn), `${prop === "DeformPercent" ? "DeformPercent" : prop.replace("Lcl ", "").charAt(0)}\x00\x01AnimCurveNode`, ""], [n("Properties70", [], chans.map(([c, v]) => P(`d|${c}`, "Number", "", "A", D(v[0]))))]));
      count("AnimationCurveNode");
      OO(cn, layer);
      OP(cn, target, prop);
      const kt = times.map((x) => Number(ktime(x)));
      for (const [c, v] of chans) {
        const cu = id();
        objects.push(
          n("AnimationCurve", [L(cu), "\x00\x01AnimCurve", ""], [
            n("Default", [D(v[0])]),
            n("KeyVer", [4008]),
            n("KeyTime", [AL(kt)]),
            n("KeyValueFloat", [AF(v)]),
            // linear between keys (the clip has a key on every frame)
            n("KeyAttrFlags", [AI([0x104])]),
            n("KeyAttrDataFloat", [AF([0, 0, 0, 0])]),
            n("KeyAttrRefCount", [AI([v.length])]),
          ]),
        );
        count("AnimationCurve");
        OP(cu, cn, `d|${c}`);
      }
    };
    for (const tr of clip.tracks) {
      const dot = tr.name.lastIndexOf(".");
      const nodeName = tr.name.slice(0, dot);
      const prop = tr.name.slice(dot + 1);
      const times = Array.from(tr.times);
      const vals = tr.values;
      const node = byName.get(nodeName);
      if (prop.startsWith("morphTargetInfluences")) {
        const key = /\[(.*)\]/.exec(prop)?.[1] ?? "";
        const ch = channels.get(`${nodeName}|${key}`);
        if (ch) curveNode(ch, "DeformPercent", [["DeformPercent", Array.from(vals, (x) => x * 100)]], times);
        continue;
      }
      const target = node && modelOf.get(node);
      if (!target) continue;
      if (prop === "quaternion") {
        const xs: number[] = [],
          ys: number[] = [],
          zs: number[] = [];
        let prev: number[] | undefined;
        for (let i = 0; i < times.length; i++) {
          prev = eulerDeg(new THREE.Quaternion(vals[i * 4], vals[i * 4 + 1], vals[i * 4 + 2], vals[i * 4 + 3]), prev);
          xs.push(prev[0]), ys.push(prev[1]), zs.push(prev[2]);
        }
        curveNode(target, "Lcl Rotation", [["X", xs], ["Y", ys], ["Z", zs]], times);
      } else if (prop === "position" || prop === "scale") {
        const ch = [0, 1, 2].map((c) => Array.from({ length: times.length }, (_, i) => vals[i * 3 + c]));
        curveNode(target, prop === "position" ? "Lcl Translation" : "Lcl Scaling", [["X", ch[0]], ["Y", ch[1]], ["Z", ch[2]]], times);
      }
    }
  }

  // ---- the file
  const fps = prep.fps || 30;
  const defs: FNode[] = [n("Version", [100]), n("Count", [[...counts.values()].reduce((a, b) => a + b, 1)]), n("ObjectType", ["GlobalSettings"], [n("Count", [1])])];
  for (const [k, c] of counts) defs.push(n("ObjectType", [k], [n("Count", [c])]));
  const top: FNode[] = [
    n("FBXHeaderExtension", [], [n("FBXHeaderVersion", [1003]), n("FBXVersion", [7400]), n("Creator", ["NekoRMedia 3D"])]),
    n("GlobalSettings", [], [
      n("Version", [1000]),
      n("Properties70", [], [
        P("UpAxis", "int", "Integer", "", I(1)),
        P("UpAxisSign", "int", "Integer", "", I(1)),
        P("FrontAxis", "int", "Integer", "", I(2)),
        P("FrontAxisSign", "int", "Integer", "", I(1)),
        P("CoordAxis", "int", "Integer", "", I(0)),
        P("CoordAxisSign", "int", "Integer", "", I(1)),
        P("OriginalUpAxis", "int", "Integer", "", I(1)),
        P("OriginalUpAxisSign", "int", "Integer", "", I(1)),
        P("UnitScaleFactor", "double", "Number", "", D(100)),
        P("OriginalUnitScaleFactor", "double", "Number", "", D(100)),
        P("TimeMode", "enum", "", "", I(14)),
        P("TimeSpanStart", "KTime", "Time", "", L(0)),
        P("TimeSpanStop", "KTime", "Time", "", L(stop)),
        P("CustomFrameRate", "double", "Number", "", D(fps)),
      ]),
    ]),
    n("Documents", [], [n("Count", [1]), n("Document", [L(id()), "Scene", "Scene"], [n("Properties70", [], [P("ActiveAnimStackName", "KString", "", "", S(clip?.name ?? ""))]), n("RootNode", [L(0)])])]),
    n("References", [], []),
    n("Definitions", [], defs),
    n("Objects", [], objects),
    n("Connections", [], links),
    n("Takes", [], clip ? [n("Current", [clip.name]), n("Take", [clip.name], [n("FileName", [`${clip.name}.tak`]), n("LocalTime", [L(0), L(stop)]), n("ReferenceTime", [L(0), L(stop)])])] : [n("Current", [""])]),
  ];
  void title;
  return encodeFbx(top);
}

// ------------------------------------------------------------ reading: what three's loader leaves out

interface RNode {
  name: string;
  props: (string | number | null)[];
  kids: RNode[];
}

/** A binary FBX's node tree (array properties are skipped, not unpacked). */
function readFbxNodes(buf: Uint8Array): RNode[] {
  if (new TextDecoder().decode(buf.subarray(0, 18)) !== "Kaydara FBX Binary") return [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ver = dv.getUint32(23, true);
  const wide = ver >= 7500;
  const td = new TextDecoder();
  const node = (p: number): [RNode | null, number] => {
    const end = wide ? Number(dv.getBigUint64(p, true)) : dv.getUint32(p, true);
    const np = wide ? Number(dv.getBigUint64(p + 8, true)) : dv.getUint32(p + 4, true);
    const head = wide ? 24 : 12;
    const nl = buf[p + head];
    if (!end) return [null, p + head + 1];
    const name = td.decode(buf.subarray(p + head + 1, p + head + 1 + nl));
    let q = p + head + 1 + nl;
    const props: (string | number | null)[] = [];
    for (let i = 0; i < np; i++) {
      const t = String.fromCharCode(buf[q++]);
      if (t === "Y") (props.push(dv.getInt16(q, true)), (q += 2));
      else if (t === "C") props.push(buf[q++]);
      else if (t === "I") (props.push(dv.getInt32(q, true)), (q += 4));
      else if (t === "F") (props.push(dv.getFloat32(q, true)), (q += 4));
      else if (t === "D") (props.push(dv.getFloat64(q, true)), (q += 8));
      else if (t === "L") (props.push(Number(dv.getBigInt64(q, true))), (q += 8));
      else if (t === "S" || t === "R") {
        const len = dv.getUint32(q, true);
        props.push(t === "S" ? td.decode(buf.subarray(q + 4, q + 4 + len)) : null);
        q += 4 + len;
      } else {
        // arrays: count, encoding, byte length
        props.push(null);
        q += 12 + dv.getUint32(q + 8, true);
      }
    }
    const kids: RNode[] = [];
    while (q < end) {
      const [k, nq] = node(q);
      q = nq;
      if (!k) break;
      kids.push(k);
    }
    return [{ name, props, kids }, end];
  };
  const out: RNode[] = [];
  let p = 27;
  while (p < buf.length - 13) {
    const [nd, np] = node(p);
    if (!nd) break;
    out.push(nd);
    p = np;
  }
  return out;
}

/** The shape keys' values an FBX was saved with (blend shape channels' DeformPercent), by channel name, 0…1. */
export function fbxShapeValues(buf: Uint8Array): Map<string, number> {
  const out = new Map<string, number>();
  const objs = readFbxNodes(buf).find((x) => x.name === "Objects");
  for (const d of objs?.kids ?? []) {
    if (d.name !== "Deformer" || d.props[2] !== "BlendShapeChannel") continue;
    const name = String(d.props[1] ?? "").split("\u0000")[0];
    const pct = d.kids.find((k) => k.name === "DeformPercent")?.props[0];
    if (typeof pct === "number") out.set(name, pct / 100);
  }
  return out;
}
