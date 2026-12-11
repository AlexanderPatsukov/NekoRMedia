// Subsurface scattering (skin, wax, marble, leaves): light goes into the surface and comes out further on, tinted.
// The fast renderer fakes it in the material's shader: light wraps past the shadow line in the scattering colour, and
// light from behind shines through towards the camera (stronger the further it goes, `sssRadius`). The path tracer
// (three-gpu-pathtracer has no true subsurface scattering) gets an approximation while the scene is handed to it:
// part of the surface turns into a rough see-through medium that soaks up light in the scattering colour over the
// radius, so thin parts glow and thick ones stay dense.
import * as THREE from "three";
import type { MatData } from "./model";
import { setHook } from "./npr";

export const defaultSss = () => ({ sss: 0.5, sssColor: "#e0502a", sssRadius: 0.1 });

interface SssU {
  nvSK: THREE.IUniform<number>;
  nvSC: THREE.IUniform<THREE.Color>;
  nvSR: THREE.IUniform<number>;
}
interface SssData {
  k: number;
  color: THREE.Color;
  radius: number;
}

const DECL = /* glsl */ `
uniform float nvSK;
uniform vec3 nvSC;
uniform float nvSR;
`;
const LINE = "reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );";
const ADD = /* glsl */ `
	{
		float nvNL = dot( geometryNormal, directLight.direction );
		float nvW = 0.35 + 0.65 * nvSK;
		float nvWrap = max( ( nvNL + nvW ) / ( 1.0 + nvW ), 0.0 ) - saturate( nvNL );
		vec3 nvBL = normalize( directLight.direction + geometryNormal * 0.35 );
		float nvBack = pow( saturate( dot( geometryViewDir, -nvBL ) ), 3.0 ) * nvSR;
		reflectedLight.directDiffuse += nvSK * ( nvWrap + nvBack ) * directLight.color * nvSC * material.diffuseColor * RECIPROCAL_PI * 2.0;
	}`;

/** Subsurface scattering on a material of the fast renderer (or off), and what the path tracer is to make of it. */
export function applySss(r: THREE.MeshPhysicalMaterial, md: MatData) {
  const ud = r.userData as { sssU?: SssU; sss?: SssData };
  const k = Math.max(0, Math.min(1, md.sss ?? 0));
  if (!k) {
    if (ud.sssU) setHook(r, "sss", null), delete ud.sssU;
    delete ud.sss;
    return;
  }
  if (!ud.sssU) {
    const U: SssU = { nvSK: { value: 0 }, nvSC: { value: new THREE.Color() }, nvSR: { value: 0 } };
    ud.sssU = U;
    setHook(
      r,
      "sss",
      (sh) => {
        Object.assign(sh.uniforms, U);
        let f = sh.fragmentShader.replace("#include <common>", `#include <common>\n${DECL}`);
        // the toon look may have put the chunk in already (it still has the line)
        if (f.includes("#include <lights_physical_pars_fragment>")) f = f.replace("#include <lights_physical_pars_fragment>", THREE.ShaderChunk.lights_physical_pars_fragment);
        sh.fragmentShader = f.replace(LINE, LINE + ADD);
      },
      "sss",
    );
  }
  const col = new THREE.Color(md.sssColor ?? "#e0502a");
  const radius = Math.max(1e-4, md.sssRadius ?? 0.1);
  ud.sssU.nvSK.value = k;
  ud.sssU.nvSC.value.copy(col);
  ud.sssU.nvSR.value = Math.min(1, radius * 5);
  ud.sss = { k, color: col, radius };
}

/** What a material becomes for the path tracer when it scatters under the surface. */
export function sssTraced(r: THREE.MeshPhysicalMaterial, d: SssData) {
  return {
    transmission: Math.max(r.transmission, 0.9 * d.k),
    roughness: Math.max(r.roughness, 0.45 + 0.25 * d.k),
    ior: r.transmission > 0 ? r.ior : 1.4,
    thickness: Math.max(r.thickness, d.radius),
    attenuationDistance: d.radius * 2,
    attenuationColor: d.color.clone().lerp(new THREE.Color(1, 1, 1), 1 - d.k).lerp(r.color, 0.35),
  };
}

/** Turns the scattering materials of `root` into the path tracer's approximation; returns how to undo it. */
export function sssForTracing(root: THREE.Object3D): () => void {
  const back: (() => void)[] = [];
  const seen = new Set<THREE.Material>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const mat of Array.isArray(m) ? m : m ? [m] : []) {
      const r = mat as THREE.MeshPhysicalMaterial;
      const d = (r.userData as { sss?: SssData }).sss;
      if (!d || seen.has(r) || !r.isMeshPhysicalMaterial) continue;
      seen.add(r);
      const keep = { transmission: r.transmission, roughness: r.roughness, ior: r.ior, thickness: r.thickness, attenuationDistance: r.attenuationDistance, attenuationColor: r.attenuationColor.clone() };
      const t = sssTraced(r, d);
      r.transmission = t.transmission;
      r.roughness = t.roughness;
      r.ior = t.ior;
      r.thickness = t.thickness;
      r.attenuationDistance = t.attenuationDistance;
      r.attenuationColor.copy(t.attenuationColor);
      back.push(() => {
        r.transmission = keep.transmission;
        r.roughness = keep.roughness;
        r.ior = keep.ior;
        r.thickness = keep.thickness;
        r.attenuationDistance = keep.attenuationDistance;
        r.attenuationColor.copy(keep.attenuationColor);
      });
    }
  });
  return () => back.forEach((f) => f());
}
