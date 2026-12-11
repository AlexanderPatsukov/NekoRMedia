// Drawing a smoke domain: a box whose pixels march through the density and flame grid (light dimmed by the smoke
// between each point and the light, flames glowing by their heat), mixed over what is behind it.
import * as THREE from "three";
import type { SmokeFrame } from "./fluid";
import { mainLight } from "./fastfx";
import { FogVolumeMaterial } from "three-gpu-pathtracer";

/** A block of a smoke grid (voxel ranges, end not included) and the mean density and fire in it. */
export interface SmokeLeaf {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  den: number;
  fl: number;
}

/**
 * The grid cut into blocks that each hold about even smoke: an octree split down where the smoke changes (to single
 * voxels, or `finest` a side at most), kept whole where it is even, left out where there is none; at most `max`
 * blocks (the evenness asked for is loosened until it fits).
 */
export function smokeLeaves(data: Uint8Array, nx: number, ny: number, nz: number, max = 24000, finest = 64): SmokeLeaf[] {
  const minX = Math.max(1, Math.ceil(nx / finest)),
    minY = Math.max(1, Math.ceil(ny / finest)),
    minZ = Math.max(1, Math.ceil(nz / finest));
  let tol = 0.035;
  for (let pass = 0; pass < 8; pass++, tol *= 1.8) {
    const out: SmokeLeaf[] = [];
    let over = false;
    const visit = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
      if (over) return;
      let den = 0,
        fl = 0,
        dmin = 1,
        dmax = 0,
        fmin = 1,
        fmax = 0;
      for (let z = z0; z < z1; z++)
        for (let y = y0; y < y1; y++)
          for (let x = x0, i = ((z * ny + y) * nx + x0) * 2; x < x1; x++, i += 2) {
            const d = data[i] / 255,
              f = data[i + 1] / 255;
            den += d;
            fl += f;
            if (d < dmin) dmin = d;
            if (d > dmax) dmax = d;
            if (f < fmin) fmin = f;
            if (f > fmax) fmax = f;
          }
      if (dmax < 0.01 && fmax < 0.02) return;
      const sx = x1 - x0 > minX,
        sy = y1 - y0 > minY,
        sz = z1 - z0 > minZ;
      if ((dmax - dmin <= tol && fmax - fmin <= tol * 3) || (!sx && !sy && !sz)) {
        const n = (x1 - x0) * (y1 - y0) * (z1 - z0);
        den /= n;
        fl /= n;
        if (den < 0.01 && fl < 0.02) return;
        out.push({ x0, y0, z0, x1, y1, z1, den, fl });
        if (out.length > max) over = true;
        return;
      }
      const mx = sx ? (x0 + x1) >> 1 : x1,
        my = sy ? (y0 + y1) >> 1 : y1,
        mz = sz ? (z0 + z1) >> 1 : z1;
      for (const [za, zb] of sz ? [[z0, mz], [mz, z1]] : [[z0, z1]])
        for (const [ya, yb] of sy ? [[y0, my], [my, y1]] : [[y0, y1]])
          for (const [xa, xb] of sx ? [[x0, mx], [mx, x1]] : [[x0, x1]]) visit(xa, ya, za, xb, yb, zb);
    };
    visit(0, 0, 0, nx, ny, nz);
    if (!over) return out;
  }
  return [];
}

/**
 * Smoke for the path tracer itself (so it shows in reflections and through glass, and shades what it hangs over):
 * each volume as blocks of even fog, fine where the smoke changes and whole where it is even (smokeLeaves), each
 * block as dense as the smoke in it, glowing where it burns. Returns what takes the blocks away again.
 */
export function smokeProxies(sc: THREE.Scene, vols: THREE.Mesh[]): () => void {
  const group = new THREE.Group();
  const box = new THREE.BoxGeometry(1, 1, 1);
  const mats = new Map<string, THREE.Material>();
  const budget = Math.max(2000, Math.floor(24000 / Math.max(1, vols.length)));
  for (const v of vols) {
    const U = (v.material as THREE.ShaderMaterial).uniforms;
    const tex = U.uTex.value as THREE.Data3DTexture | null;
    if (!tex) continue;
    const { width: nx, height: ny, depth: nz } = tex.image;
    const data = tex.image.data as Uint8Array;
    v.updateMatrixWorld();
    const sc3 = new THREE.Vector3();
    v.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), sc3);
    const rot = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(v.matrixWorld));
    // the shader's thickness: optical depth per box length, so per metre along the box's (mean) side
    const k = (Number(U.uThick.value) || 1) * 24;
    const unit = (sc3.x + sc3.y + sc3.z) / 3;
    const col = U.uColor.value as THREE.Color;
    for (const L of smokeLeaves(data, nx, ny, nz, budget)) {
      // blocks of like density share a material
      const dq = Math.round(L.den * 64) / 64,
        fq = Math.round(L.fl * 16) / 16;
      if (dq <= 0 && fq <= 0) continue;
      const key = `${dq}|${fq}|${col.getHexString()}`;
      let mat = mats.get(key);
      if (!mat) {
        const fm = new FogVolumeMaterial() as FogVolumeMaterial & { density: number; color: THREE.Color; emissive: THREE.Color; emissiveIntensity: number };
        fm.color.copy(col);
        fm.density = Math.max(0.0005, (dq * k) / Math.max(1e-6, unit));
        if (fq > 0) fm.emissive.setRGB(1, 0.45, 0.1), (fm.emissiveIntensity = fq * 6);
        mats.set(key, (mat = fm));
      }
      const m = new THREE.Mesh(box, mat);
      m.position.set((L.x0 + L.x1) / 2 / nx - 0.5, (L.y0 + L.y1) / 2 / ny - 0.5, (L.z0 + L.z1) / 2 / nz - 0.5).applyMatrix4(v.matrixWorld);
      m.quaternion.copy(rot);
      m.scale.set((sc3.x * (L.x1 - L.x0)) / nx, (sc3.y * (L.y1 - L.y0)) / ny, (sc3.z * (L.z1 - L.z0)) / nz);
      m.userData.smokeProxy = true;
      group.add(m);
    }
  }
  sc.add(group);
  return () => {
    group.removeFromParent();
    box.dispose();
    for (const m of mats.values()) m.dispose();
  };
}

const VERT = /* glsl */ `
out vec3 vOrigin;
out vec3 vDir;
void main() {
  vOrigin = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  vDir = position - vOrigin;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler3D uTex;
uniform float uThick;
uniform vec3 uColor;
uniform vec3 uLight;
uniform vec3 uLightPos;
uniform float uPoint;
uniform vec3 uLightCol;
uniform float uFlame;
in vec3 vOrigin;
in vec3 vDir;
layout(location = 0) out highp vec4 nvColor;
vec2 hitBox(vec3 o, vec3 d) {
  vec3 inv = 1.0 / d;
  vec3 t0 = (vec3(-0.5) - o) * inv, t1 = (vec3(0.5) - o) * inv;
  vec3 a = min(t0, t1), b = max(t0, t1);
  return vec2(max(max(a.x, a.y), a.z), min(min(b.x, b.y), b.z));
}
vec3 fireColor(float f) {
  // dark red, orange, then yellow-white as it gets hotter
  return vec3(1.0, 0.28, 0.03) * f * 1.8 + vec3(1.0, 0.55, 0.12) * f * f * 1.4 + vec3(1.0, 0.9, 0.6) * pow(f, 6.0) * 0.8;
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 d = normalize(vDir);
  vec2 b = hitBox(vOrigin, d);
  if (b.x > b.y) discard;
  b.x = max(b.x, 0.0);
  const int N = 112;
  float dt = (b.y - b.x) / float(N);
  vec3 p = vOrigin + d * (b.x + dt * hash(gl_FragCoord.xy));
  vec3 col = vec3(0.0);
  float T = 1.0;
  float k = uThick * 24.0;
  for (int i = 0; i < N; i++) {
    if (T < 0.01) break;
    vec4 s = texture(uTex, p + 0.5);
    float den = s.r, fl = s.g;
    if (den + fl > 0.003) {
      float a = 1.0 - exp(-den * k * dt);
      // light reaching this point through the smoke towards the light
      float sh = 0.0;
      vec3 q = p;
      vec3 Ld = uPoint > 0.5 ? normalize(uLightPos - p) : uLight;
      for (int j = 0; j < 6; j++) {
        q += Ld * 0.07;
        if (any(greaterThan(abs(q), vec3(0.5)))) break;
        sh += texture(uTex, q + 0.5).r;
      }
      float lit = exp(-sh * k * 0.07);
      col += T * a * uColor * (0.3 + 0.7 * lit * uLightCol);
      col += T * fireColor(fl) * uFlame * dt * 6.0;
      T *= 1.0 - a;
    }
    p += d * dt;
  }
  nvColor = vec4(col, 1.0 - T);
}`;

export function volumeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uTex: { value: null },
      uThick: { value: 1 },
      uColor: { value: new THREE.Color(0.6, 0.6, 0.6) },
      uLight: { value: new THREE.Vector3(0.35, 0.85, 0.4).normalize() },
      uLightPos: { value: new THREE.Vector3() },
      uPoint: { value: 0 },
      uLightCol: { value: new THREE.Color(1, 1, 1) },
      uFlame: { value: 1 },
    },
    side: THREE.BackSide,
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
  });
}

/**
 * Light inside the smoke from the scene's main light (its direction, or a lamp's place, in the box's own space, and
 * its colour). Nothing changes without a light (the last one stays).
 */
export function lightVolume(vol: THREE.Mesh, light: THREE.Light | null) {
  if (!light) return;
  const U = (vol.material as THREE.ShaderMaterial).uniforms;
  vol.updateMatrixWorld();
  light.updateMatrixWorld();
  const inv = vol.matrixWorld.clone().invert();
  const pos = new THREE.Vector3().setFromMatrixPosition(light.matrixWorld);
  if ((light as THREE.DirectionalLight).isDirectionalLight) {
    const tgt = (light as THREE.DirectionalLight).target;
    tgt.updateMatrixWorld();
    const dir = pos.clone().sub(new THREE.Vector3().setFromMatrixPosition(tgt.matrixWorld));
    // a direction into the box's space (stretched with it): marching steps stay the same length there
    (U.uLight.value as THREE.Vector3).copy(dir).transformDirection(inv).normalize();
    U.uPoint.value = 0;
  } else {
    (U.uLightPos.value as THREE.Vector3).copy(pos).applyMatrix4(inv);
    U.uPoint.value = 1;
  }
  const c = light.color;
  const m = Math.max(c.r, c.g, c.b, 1e-4);
  (U.uLightCol.value as THREE.Color).setRGB(c.r / m, c.g / m, c.b / m);
}

/** Keeps a volume lit by the main light of the scene it is drawn in. */
export function followLight(vol: THREE.Mesh) {
  vol.onBeforeRender = (_r, scene) => lightVolume(vol, mainLight(scene));
}

/** The grid as a 3D texture (density in red, flame in green). */
export function volumeTexture(fr: SmokeFrame, old?: THREE.Data3DTexture | null): THREE.Data3DTexture {
  if (old && old.image.width === fr.nx && old.image.height === fr.ny && old.image.depth === fr.nz) {
    (old.image.data as Uint8Array).set(fr.data);
    old.needsUpdate = true;
    return old;
  }
  old?.dispose();
  const tex = new THREE.Data3DTexture(fr.data.slice(), fr.nx, fr.ny, fr.nz);
  tex.format = THREE.RGFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

const SHADOW_FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler2D tDepth;
uniform sampler3D uTex;
uniform mat4 uInvViewProj;
uniform mat4 uInvModel;
uniform vec3 uLight;
uniform vec3 uLightPos;
uniform float uPoint;
uniform float uThick;
uniform float uStrength;
in vec2 vUv;
layout(location = 0) out highp vec4 nvColor;
vec2 hitBox(vec3 o, vec3 d) {
  vec3 inv = 1.0 / d;
  vec3 t0 = (vec3(-0.5) - o) * inv, t1 = (vec3(0.5) - o) * inv;
  vec3 a = min(t0, t1), b = max(t0, t1);
  return vec2(max(max(a.x, a.y), a.z), min(min(b.x, b.y), b.z));
}
void main() {
  float z = texture(tDepth, vUv).x;
  if (z >= 0.99999) { nvColor = vec4(1.0); return; }
  vec4 w = uInvViewProj * vec4(vUv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0);
  vec3 p = (uInvModel * vec4(w.xyz / w.w, 1.0)).xyz;
  vec3 L = uPoint > 0.5 ? uLightPos - p : uLight;
  float far = uPoint > 0.5 ? length(L) : 1e9;
  L = normalize(L);
  vec2 b = hitBox(p, L);
  b.x = max(b.x, 0.0);
  b.y = min(b.y, far);
  if (b.y <= b.x) { nvColor = vec4(1.0); return; }
  const int N = 32;
  float dt = (b.y - b.x) / float(N);
  float sum = 0.0;
  vec3 q = p + L * (b.x + dt * 0.5);
  for (int i = 0; i < N; i++) { sum += texture(uTex, q + 0.5).r; q += L * dt; }
  float T = exp(-sum * uThick * 24.0 * dt);
  nvColor = vec4(vec3(mix(1.0, T, uStrength)), 1.0);
}`;

let shadowMat: THREE.ShaderMaterial | null = null;
/** The smoke's shadows on what the depth shows: the picture darkened where the light passes through smoke. */
function smokeShadows(gl: THREE.WebGLRenderer, depth: THREE.DepthTexture, cam: THREE.Camera, vols: THREE.Mesh[], light: THREE.Light | null) {
  if (!light) return;
  shadowMat ??= new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `out vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: SHADOW_FRAG,
    uniforms: {
      tDepth: { value: null },
      uTex: { value: null },
      uInvViewProj: { value: new THREE.Matrix4() },
      uInvModel: { value: new THREE.Matrix4() },
      uLight: { value: new THREE.Vector3() },
      uLightPos: { value: new THREE.Vector3() },
      uPoint: { value: 0 },
      uThick: { value: 1 },
      uStrength: { value: 0.85 },
    },
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.DstColorFactor,
    blendDst: THREE.ZeroFactor,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), shadowMat);
  quad.frustumCulled = false;
  const U = shadowMat.uniforms;
  U.tDepth.value = depth;
  cam.updateMatrixWorld();
  (U.uInvViewProj.value as THREE.Matrix4).multiplyMatrices(cam.matrixWorld, (cam as THREE.PerspectiveCamera).projectionMatrixInverse);
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  for (const v of vols) {
    lightVolume(v, light);
    const VU = (v.material as THREE.ShaderMaterial).uniforms;
    U.uTex.value = VU.uTex.value;
    U.uThick.value = VU.uThick.value;
    (U.uLight.value as THREE.Vector3).copy(VU.uLight.value as THREE.Vector3);
    (U.uLightPos.value as THREE.Vector3).copy(VU.uLightPos.value as THREE.Vector3);
    U.uPoint.value = VU.uPoint.value;
    (U.uInvModel.value as THREE.Matrix4).copy(v.matrixWorld).invert();
    gl.render(quad, ortho);
  }
  quad.geometry.dispose();
}

/**
 * Smoke volumes drawn over what is already in the canvas (a path traced picture): the other meshes' depth first, so
 * what stands in front of the smoke hides it, then the volumes mixed over. `hide`: hides what must not give depth
 * (fog boxes), returning what shows it again.
 */
export function smokeOver(gl: THREE.WebGLRenderer, sc: THREE.Scene, cam: THREE.Camera, vols: THREE.Mesh[], hide: () => () => void) {
  if (!vols.length) return;
  const none = new THREE.MeshBasicMaterial({ colorWrite: false });
  const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
  vols.forEach((v) => (v.visible = false));
  // only solid meshes give depth: lines, points and helpers stay out of it
  const off: THREE.Object3D[] = [];
  sc.traverseVisible((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && !m.userData.volume && o.layers.mask !== 2) swapped.push([m, m.material]);
    else if (!m.isMesh && (o as THREE.Line).material) off.push(o);
    else if (m.isMesh && o.layers.mask === 2) off.push(o);
  });
  off.forEach((o) => (o.visible = false));
  const bg = sc.background,
    auto = gl.autoClear;
  sc.background = null;
  gl.autoClear = false;
  const back = hide();
  const light = mainLight(sc);
  const size = gl.getDrawingBufferSize(new THREE.Vector2());
  const depth = new THREE.WebGLRenderTarget(size.x, size.y, { depthTexture: new THREE.DepthTexture(size.x, size.y, THREE.UnsignedIntType), depthBuffer: true });
  try {
    for (const [m] of swapped) m.material = none;
    // the depth twice: as a picture (the shadows on the surfaces) and in the canvas (the smoke hidden behind things)
    gl.setRenderTarget(depth);
    gl.clear();
    gl.render(sc, cam);
    gl.setRenderTarget(null);
    smokeShadows(gl, depth.depthTexture!, cam, vols, light);
    gl.clearDepth();
    gl.render(sc, cam);
    for (const [m, mat] of swapped) m.material = mat;
    vols.forEach((v) => (v.visible = true));
    for (const v of vols) lightVolume(v, light), gl.render(v, cam);
  } finally {
    for (const [m, mat] of swapped) m.material = mat;
    vols.forEach((v) => (v.visible = true));
    off.forEach((o) => (o.visible = true));
    sc.background = bg;
    gl.autoClear = auto;
    back();
    none.dispose();
    depth.depthTexture?.dispose();
    depth.dispose();
  }
}
