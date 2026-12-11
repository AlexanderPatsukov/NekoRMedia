// Baking into textures: ambient occlusion (how much of the sky each spot of the surface sees, from depth pictures of
// the scene taken from a few hundred directions), normals from a detailed model onto a simple one (a ray from each
// texel of the simple one finds the detailed surface; its normal is stored in the simple one's tangent space) and a
// node material into plain pictures (colour, roughness / metalness, normal, glow) so it works everywhere.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { bakeNodes, disposeBaked, type NodeState } from "./bake";
import type { MatData } from "./model";
import { glToCanvas, spreadEdges } from "./texpaint";

export interface BakeJob {
  cancel: boolean;
  progress?: (f: number) => void;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** The pixels of a byte render target as a picture. */
export function readTarget(r: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget): HTMLCanvasElement {
  const { width: w, height: h } = rt;
  const px = new Uint8Array(w * h * 4);
  r.readRenderTargetPixels(rt, 0, 0, w, h, px);
  return glToCanvas(px, w, h);
}

const UV_VERT = /* glsl */ `
uniform mat4 uWorld;
varying vec3 vW;
varying vec3 vN;
void main() {
  vec4 wp = uWorld * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(uWorld) * normal);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const AO_FRAG = /* glsl */ `
#include <packing>
uniform sampler2D uDepth;
uniform mat4 uLight;
uniform vec3 uDir;
uniform float uBias;
uniform float uCover;
varying vec3 vW;
varying vec3 vN;
void main() {
  if (uCover > 0.5) { gl_FragColor = vec4(1.0); return; }
  vec3 n = normalize(vN);
  float w = dot(n, uDir);
  if (w <= 0.0) { gl_FragColor = vec4(0.0); return; }
  // lifted off the surface along its normal, then into the depth picture taken looking back along uDir
  vec4 c = uLight * vec4(vW + n * uBias, 1.0);
  vec3 p = c.xyz / c.w * 0.5 + 0.5;
  float d = unpackRGBAToDepth(texture2D(uDepth, p.xy));
  float seen = (p.z <= d + 0.0015) ? 1.0 : 0.0;
  gl_FragColor = vec4(seen * w, w, 0.0, 0.0);
}`;

const AO_OUT_FRAG = /* glsl */ `
uniform sampler2D uAcc;
uniform float uGamma;
varying vec2 vUv;
void main() {
  vec4 a = texture2D(uAcc, vUv);
  float v = a.g > 0.0 ? a.r / a.g : 1.0;
  v = pow(clamp(v, 0.0, 1.0), uGamma);
  gl_FragColor = vec4(vec3(v), 1.0);
}`;
const QUAD_VERT = "varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";

/** Evenly spread directions over the sphere. */
function sphereDirs(n: number): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y);
    out.push(new THREE.Vector3(Math.cos(ga * i) * r, y, Math.sin(ga * i) * r));
  }
  return out;
}

/** Which texels the mesh's UV layout covers (a mask, top-down rows like a picture). */
function coverMask(r: THREE.WebGLRenderer, scene: THREE.Scene, mat: THREE.ShaderMaterial, size: number): Uint8Array {
  const rt = new THREE.WebGLRenderTarget(size, size, { depthBuffer: false });
  mat.uniforms.uCover.value = 1;
  const blend = mat.blending;
  mat.blending = THREE.NoBlending;
  r.setRenderTarget(rt);
  r.setClearColor(0x000000, 0);
  r.clear();
  r.render(scene, new THREE.OrthographicCamera());
  mat.blending = blend;
  mat.uniforms.uCover.value = 0;
  const px = new Uint8Array(size * size * 4);
  r.readRenderTargetPixels(rt, 0, 0, size, size, px);
  rt.dispose();
  const m = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) m[(size - 1 - y) * size + x] = px[(y * size + x) * 4 + 3] > 0 ? 1 : 0;
  return m;
}

/**
 * Ambient occlusion of `target` (a mesh with UVs) among `blockers` (every mesh that can shade it, itself too): a grey
 * picture, white where the surface sees all the sky. `rays`: directions; `soft` > 1 darkens it more.
 */
export async function bakeAO(r: THREE.WebGLRenderer, target: THREE.Mesh, blockers: THREE.Mesh[], size: number, rays: number, job: BakeJob, soft = 1): Promise<HTMLCanvasElement | null> {
  const geo = target.geometry;
  if (!geo.attributes.uv) return null;
  target.updateMatrixWorld();
  // the scene's extent: the depth pictures cover it
  const box = new THREE.Box3();
  for (const m of blockers) {
    m.updateMatrixWorld();
    box.expandByObject(m);
  }
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const R = Math.max(1e-3, sphere.radius);
  const prevTarget = r.getRenderTarget(),
    prevClear = r.getClearColor(new THREE.Color()),
    prevAlpha = r.getClearAlpha(),
    prevAuto = r.autoClear;
  const depthSize = 2048;
  const depthRT = new THREE.WebGLRenderTarget(depthSize, depthSize, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const accRT = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const dScene = new THREE.Scene();
  const dMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  for (const m of blockers) {
    const c = new THREE.Mesh(m.geometry, dMat);
    c.matrixAutoUpdate = c.matrixWorldAutoUpdate = false;
    c.matrixWorld.copy(m.matrixWorld);
    c.frustumCulled = false;
    dScene.add(c);
  }
  const aoMat = new THREE.ShaderMaterial({
    vertexShader: UV_VERT,
    fragmentShader: AO_FRAG,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    uniforms: { uDepth: { value: depthRT.texture }, uLight: { value: new THREE.Matrix4() }, uDir: { value: new THREE.Vector3() }, uBias: { value: R * 0.004 }, uCover: { value: 0 }, uWorld: { value: target.matrixWorld.clone() } },
  });
  const uvScene = new THREE.Scene();
  const uvMesh = new THREE.Mesh(geo, aoMat);
  uvMesh.frustumCulled = false;
  uvScene.add(uvMesh);
  const flat = new THREE.OrthographicCamera();
  const cam = new THREE.OrthographicCamera(-R, R, R, -R, 0.01, R * 4);
  r.autoClear = false;
  r.setRenderTarget(accRT);
  r.setClearColor(0x000000, 0);
  r.clear();
  const dirs = sphereDirs(rays);
  try {
    for (let i = 0; i < dirs.length; i++) {
      if (job.cancel) return null;
      const d = dirs[i];
      // looking back at the scene from far along d
      cam.position.copy(sphere.center).addScaledVector(d, R * 2);
      cam.lookAt(sphere.center);
      cam.updateMatrixWorld();
      r.setRenderTarget(depthRT);
      r.setClearColor(0xffffff, 1);
      r.clear();
      r.render(dScene, cam);
      aoMat.uniforms.uLight.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      aoMat.uniforms.uDir.value.copy(d);
      r.setRenderTarget(accRT);
      r.render(uvScene, flat);
      if (i % 16 === 15) {
        job.progress?.(i / dirs.length);
        await tick();
      }
    }
    // the result as bytes
    const out = new THREE.WebGLRenderTarget(size, size, { depthBuffer: false });
    const qm = new THREE.ShaderMaterial({ vertexShader: QUAD_VERT, fragmentShader: AO_OUT_FRAG, uniforms: { uAcc: { value: accRT.texture }, uGamma: { value: soft } }, depthTest: false, depthWrite: false });
    const qs = new THREE.Scene();
    const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), qm);
    q.frustumCulled = false;
    qs.add(q);
    r.setRenderTarget(out);
    r.autoClear = true;
    r.render(qs, flat);
    const px = new Uint8Array(size * size * 4);
    r.readRenderTargetPixels(out, 0, 0, size, size, px);
    out.dispose();
    qm.dispose();
    q.geometry.dispose();
    const c = glToCanvas(px, size, size);
    const mask = coverMask(r, uvScene, aoMat, size);
    const g = c.getContext("2d", { willReadFrequently: true })!;
    const img = g.getImageData(0, 0, size, size);
    spreadEdges(img.data, mask, size, size, 4);
    g.putImageData(img, 0, 0);
    return c;
  } finally {
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevClear, prevAlpha);
    r.autoClear = prevAuto;
    depthRT.dispose();
    accRT.dispose();
    dMat.dispose();
    aoMat.dispose();
  }
}

// ------------------------------------------------------------ normals, detailed onto simple

/** A mesh's triangles in world space (positions and normals, three corners each). */
function worldTris(m: THREE.Mesh): { pos: Float32Array; nrm: Float32Array } {
  m.updateMatrixWorld();
  return trisOf(m.geometry, m.matrixWorld);
}
function trisOf(geo: THREE.BufferGeometry, M: THREE.Matrix4): { pos: Float32Array; nrm: Float32Array } {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.attributes.position,
    n = g.attributes.normal;
  const N = new THREE.Matrix3().getNormalMatrix(M);
  const pos = new Float32Array(p.count * 3),
    nrm = new Float32Array(p.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).applyMatrix4(M);
    pos.set([v.x, v.y, v.z], i * 3);
    if (n) v.fromBufferAttribute(n, i).applyMatrix3(N).normalize();
    else v.set(0, 0, 1);
    nrm.set([v.x, v.y, v.z], i * 3);
  }
  if (g !== geo) g.dispose();
  return { pos, nrm };
}

/**
 * Normals of the detailed meshes (`high`) baked onto `low` (with UVs) as a tangent-space normal map (OpenGL, green
 * up). `reach`: how far from the simple surface the detailed one is looked for (0: 3% of the size).
 */
export async function bakeNormals(low: THREE.Mesh, high: THREE.Mesh[], size: number, job: BakeJob, reach = 0): Promise<HTMLCanvasElement | null> {
  const lg = low.geometry.index ? low.geometry.toNonIndexed() : low.geometry;
  const uv = lg.attributes.uv;
  if (!uv) return null;
  low.updateMatrixWorld();
  const lw = trisOf(lg, low.matrixWorld);
  // the detailed surface, all in one, for rays
  const parts = high.map(worldTris);
  const total = parts.reduce((s, p) => s + p.pos.length, 0);
  const hp = new Float32Array(total),
    hn = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    hp.set(p.pos, off);
    hn.set(p.nrm, off);
    off += p.pos.length;
  }
  const hg = new THREE.BufferGeometry();
  hg.setAttribute("position", new THREE.BufferAttribute(hp, 3));
  const bvh = new MeshBVH(hg);
  hg.computeBoundingBox();
  const span = hg.boundingBox!.getSize(new THREE.Vector3()).length();
  const far = reach > 0 ? reach : span * 0.03;
  const W = size,
    H = size;
  const px = new Uint8ClampedArray(W * H * 4);
  const mask = new Uint8Array(W * H);
  const ray = new THREE.Ray();
  const P = new THREE.Vector3(),
    Nn = new THREE.Vector3(),
    T = new THREE.Vector3(),
    B = new THREE.Vector3(),
    tmp = new THREE.Vector3();
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3();
  const hit = (dir: THREE.Vector3): { d: number; n: THREE.Vector3 } | null => {
    ray.origin.copy(P);
    ray.direction.copy(dir);
    const h = bvh.raycastFirst(ray, THREE.DoubleSide, 0, far) as { distance: number; point: THREE.Vector3; faceIndex: number } | null;
    if (!h) return null;
    const f = h.faceIndex * 9;
    a.fromArray(hp, f);
    b.fromArray(hp, f + 3);
    c.fromArray(hp, f + 6);
    const bc = THREE.Triangle.getBarycoord(h.point, a, b, c, tmp);
    if (!bc) return null;
    const n = new THREE.Vector3(
      hn[f] * bc.x + hn[f + 3] * bc.y + hn[f + 6] * bc.z,
      hn[f + 1] * bc.x + hn[f + 4] * bc.y + hn[f + 7] * bc.z,
      hn[f + 2] * bc.x + hn[f + 5] * bc.y + hn[f + 8] * bc.z,
    ).normalize();
    return { d: h.distance, n };
  };
  const tris = lw.pos.length / 9;
  const neg = new THREE.Vector3();
  let last = performance.now();
  for (let t = 0; t < tris; t++) {
    if (job.cancel) return null;
    const i0 = t * 3;
    const u0 = uv.getX(i0) * W,
      v0 = (1 - uv.getY(i0)) * H,
      u1 = uv.getX(i0 + 1) * W,
      v1 = (1 - uv.getY(i0 + 1)) * H,
      u2 = uv.getX(i0 + 2) * W,
      v2 = (1 - uv.getY(i0 + 2)) * H;
    const area = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
    if (Math.abs(area) < 1e-9) continue;
    // the face's tangent and bitangent from its UVs (as the viewport's normal mapping works them out)
    const p0 = new THREE.Vector3().fromArray(lw.pos, i0 * 3),
      p1 = new THREE.Vector3().fromArray(lw.pos, i0 * 3 + 3),
      p2 = new THREE.Vector3().fromArray(lw.pos, i0 * 3 + 6);
    const e1 = p1.clone().sub(p0),
      e2 = p2.clone().sub(p0);
    const du1 = uv.getX(i0 + 1) - uv.getX(i0),
      dv1 = uv.getY(i0 + 1) - uv.getY(i0),
      du2 = uv.getX(i0 + 2) - uv.getX(i0),
      dv2 = uv.getY(i0 + 2) - uv.getY(i0);
    const rr = du1 * dv2 - du2 * dv1;
    if (Math.abs(rr) < 1e-12) continue;
    const fT = e1.clone().multiplyScalar(dv2).addScaledVector(e2, -dv1).divideScalar(rr).normalize();
    const fB = e2.clone().multiplyScalar(du1).addScaledVector(e1, -du2).divideScalar(rr).normalize();
    const x0 = Math.max(0, Math.floor(Math.min(u0, u1, u2))),
      x1 = Math.min(W - 1, Math.ceil(Math.max(u0, u1, u2))),
      y0 = Math.max(0, Math.floor(Math.min(v0, v1, v2))),
      y1 = Math.min(H - 1, Math.ceil(Math.max(v0, v1, v2)));
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const qx = x + 0.5,
          qy = y + 0.5;
        // barycentric in UV space
        const w1 = ((qx - u0) * (v2 - v0) - (u2 - u0) * (qy - v0)) / area,
          w2 = ((u1 - u0) * (qy - v0) - (qx - u0) * (v1 - v0)) / area,
          w0 = 1 - w1 - w2;
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
        const k = y * W + x;
        if (mask[k]) continue;
        P.set(0, 0, 0).addScaledVector(p0, w0).addScaledVector(p1, w1).addScaledVector(p2, w2);
        Nn.set(
          lw.nrm[i0 * 3] * w0 + lw.nrm[i0 * 3 + 3] * w1 + lw.nrm[i0 * 3 + 6] * w2,
          lw.nrm[i0 * 3 + 1] * w0 + lw.nrm[i0 * 3 + 4] * w1 + lw.nrm[i0 * 3 + 7] * w2,
          lw.nrm[i0 * 3 + 2] * w0 + lw.nrm[i0 * 3 + 5] * w1 + lw.nrm[i0 * 3 + 8] * w2,
        ).normalize();
        // the nearest detailed surface out along the normal or in against it
        const out = hit(Nn);
        const inn = hit(neg.copy(Nn).negate());
        const best = out && inn ? (out.d <= inn.d ? out : inn) : out ?? inn;
        let n = Nn;
        if (best) n = best.n;
        // into the tangent frame: T, B kept as the face has them, N the smooth normal
        T.copy(fT);
        B.copy(fB);
        const m = new THREE.Matrix3().set(T.x, B.x, Nn.x, T.y, B.y, Nn.y, T.z, B.z, Nn.z);
        const det = m.determinant();
        const tn = Math.abs(det) > 1e-9 ? n.clone().applyMatrix3(m.clone().invert()).normalize() : new THREE.Vector3(0, 0, 1);
        px[k * 4] = tn.x * 127.5 + 127.5;
        px[k * 4 + 1] = tn.y * 127.5 + 127.5;
        px[k * 4 + 2] = tn.z * 127.5 + 127.5;
        px[k * 4 + 3] = 255;
        mask[k] = 1;
      }
    if (performance.now() - last > 60) {
      last = performance.now();
      job.progress?.(t / tris);
      await tick();
    }
  }
  if (lg !== low.geometry) lg.dispose();
  hg.dispose();
  // empty texels: flat
  for (let k = 0; k < W * H; k++)
    if (!mask[k]) {
      px[k * 4] = 128;
      px[k * 4 + 1] = 128;
      px[k * 4 + 2] = 255;
      px[k * 4 + 3] = 255;
    }
  const grown = mask.slice();
  spreadEdges(px, grown, W, H, 4);
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const g = cv.getContext("2d")!;
  const img = g.createImageData(W, H);
  img.data.set(px);
  g.putImageData(img, 0, 0);
  return cv;
}

// ------------------------------------------------------------ node material into pictures

/** A node material baked into pictures: what goes into the material's maps (data URLs) when it stops using nodes. */
export function bakeMaterial(r: THREE.WebGLRenderer, mesh: THREE.Mesh, live: THREE.MeshPhysicalMaterial, size: number): Partial<MatData> | null {
  const st = (live.userData as { nv?: NodeState }).nv;
  if (!st) return null;
  const b = bakeNodes(r, mesh, live, size);
  if (!b) return null;
  try {
    const rtOf = (t: THREE.Texture | null) => b.targets.find((x) => x.texture === t) ?? null;
    const url = (t: THREE.Texture | null) => {
      const rt = rtOf(t);
      return rt ? readTarget(r, rt).toDataURL("image/png") : undefined;
    };
    const orm = url(b.mat.roughnessMap);
    return {
      map: url(b.mat.map),
      roughMap: orm,
      metalMap: orm,
      normalMap: b.mat.normalMap ? url(b.mat.normalMap) : undefined,
      emitPic: url(b.mat.emissiveMap),
      color: "#ffffff",
      rough: 1,
      metal: 1,
      emissive: "#ffffff",
      emit: b.mat.emissiveIntensity,
      useNodes: false,
    };
  } finally {
    disposeBaked(b);
  }
}

