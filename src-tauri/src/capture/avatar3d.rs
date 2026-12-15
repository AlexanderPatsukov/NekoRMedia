//! The 3D avatar drawn on the graphics card, in the compositor's thread, from what the VTuber tab sends (see `pose`).
//!
//! It is drawn the way three.js draws it in the tab, so the run looks the same: the same skinning (each point moved
//! by its four bones), morph targets (the face), materials (three-vrm's MToon worked out the same way; three.js's
//! standard, toon and unlit ones as they are without their environment maps), outlines, lights, order of parts and
//! blending, 4× multisampled; its colours worked out in linear light and stored as sRGB, straight alpha, as the tab's
//! WebGL canvas holds them. Normal maps are not used (the parts are lit by their points' normals).

use super::pose::{self, Frame, Geometry, Picture};
use std::collections::HashMap;
use std::sync::Arc;
use windows::core::PCSTR;
use windows::Win32::Graphics::Direct3D::Fxc::{D3DCompile, D3DCOMPILE_OPTIMIZATION_LEVEL3};
use windows::Win32::Graphics::Direct3D::{ID3DBlob, D3D11_SRV_DIMENSION_TEXTURE2D, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;

type R<T> = windows::core::Result<T>;

fn some<T>(v: Option<T>) -> R<T> {
    v.ok_or_else(windows::core::Error::empty)
}

const SHADER: &str = r#"
cbuffer F : register(b0) { float4 proj[4]; float4 keyColor; float4 keyDir; float4 ambient; float4 sky; float4 ground; float4 skyDir; };
cbuffer D : register(b1) {
    float4 mv[4]; float4 unbind[4]; float4 bind[4]; float4 nm[3];
    uint4 has;   // normals, texture places, bones, colours
    uint4 at;    // first bone, morph targets used, the first of them in the list, points
    uint4 more;  // morph normals, side drawn (0 front, 1 back, 2 both)
    float4 w[9]; // the material's words (see pose::Material)
    float4 tx[16];
};
StructuredBuffer<float3> P : register(t0);
StructuredBuffer<float3> N : register(t1);
StructuredBuffer<float2> UV : register(t2);
StructuredBuffer<uint4> J : register(t3);
StructuredBuffer<float4> WT : register(t4);
StructuredBuffer<float4> C : register(t5);
StructuredBuffer<float3> MP : register(t6);
StructuredBuffer<float3> MN : register(t7);
StructuredBuffer<float4> BONES : register(t8);
StructuredBuffer<float2> MORPH : register(t9);
Texture2D T0 : register(t10); Texture2D T1 : register(t11); Texture2D T2 : register(t12); Texture2D T3 : register(t13);
Texture2D T4 : register(t14); Texture2D T5 : register(t15); Texture2D T6 : register(t16); Texture2D T7 : register(t17);
SamplerState S0 : register(s0); SamplerState S1 : register(s1); SamplerState S2 : register(s2); SamplerState S3 : register(s3);
SamplerState S4 : register(s4); SamplerState S5 : register(s5); SamplerState S6 : register(s6); SamplerState S7 : register(s7);

static const float PI = 3.141592653589793;

float W(uint k) { return w[k >> 2][k & 3]; }
float3 W3(uint k) { return float3(W(k), W(k + 1), W(k + 2)); }
uint kind() { return asuint(w[0].x); }
uint flags() { return asuint(w[0].y); }
bool hasPic(uint i) { return tx[i * 2 + 1].z != 0; }
float2 place(uint i, float2 uv) {
    float4 a = tx[i * 2], b = tx[i * 2 + 1];
    return float2(a.x * uv.x + a.z * uv.y + b.x, a.y * uv.x + a.w * uv.y + b.y);
}

float4 col4(float4 m[4], float4 v) { return m[0] * v.x + m[1] * v.y + m[2] * v.z + m[3] * v.w; }
float4 bone(uint j, float4 v) {
    uint b = (at.x + j) * 4;
    return BONES[b] * v.x + BONES[b + 1] * v.y + BONES[b + 2] * v.z + BONES[b + 3] * v.w;
}

struct VO {
    float4 pos : SV_Position;
    float3 vpos : TEXCOORD0;
    float3 n : TEXCOORD1;
    float2 uv : TEXCOORD2;
    float4 col : TEXCOORD3;
};

VO vs(uint id : SV_VertexID) {
    float3 p = P[id];
    float3 n = has.x != 0 ? N[id] : float3(0, 0, 1);
    for (uint k = 0; k < at.y; k++) {
        float2 m = MORPH[at.z + k];
        uint t = (uint)m.x * at.w + id;
        p += MP[t] * m.y;
        if (more.x != 0) n += MN[t] * m.y;
    }
    float4 sp = float4(p, 1);
    float3 sn = n;
    if (has.z != 0) {
        uint4 j = J[id];
        float4 wt = WT[id];
        float4 b = col4(bind, float4(p, 1));
        float4 s = bone(j.x, b) * wt.x + bone(j.y, b) * wt.y + bone(j.z, b) * wt.z + bone(j.w, b) * wt.w;
        sp = col4(unbind, s);
        float4 bn = col4(bind, float4(n, 0));
        float4 s2 = bone(j.x, bn) * wt.x + bone(j.y, bn) * wt.y + bone(j.z, bn) * wt.z + bone(j.w, bn) * wt.w;
        sn = col4(unbind, s2).xyz;
    }
    sn = normalize(sn);
    float3 tn = nm[0].xyz * sn.x + nm[1].xyz * sn.y + nm[2].xyz * sn.z;
    VO o;
    o.uv = has.y != 0 ? UV[id] : float2(0.5, 0.5);
    float4 mvp = col4(mv, sp);
    o.vpos = mvp.xyz;
    float4 q = mvp;
    if ((flags() & 8) != 0) {
        float3 off = W(29) * length(tn) * sn;
        if (hasPic(6)) off *= T6.SampleLevel(S6, place(6, o.uv), 0).g;
        if ((flags() & 16) != 0) off *= -mvp.z / proj[1].y;
        q = col4(mv, sp + float4(off, 0));
    }
    float4 c = col4(proj, q);
    if ((flags() & 8) != 0) c.z += 1e-6 * c.w;
    c.z = (c.z + c.w) * 0.5;
    o.pos = c;
    if (more.y == 1) tn = -tn;
    o.n = normalize(tn);
    o.col = has.w != 0 ? C[id] : float4(1, 1, 1, 1);
    return o;
}

float linearstep(float a, float b, float t) { return saturate((t - a) / (b - a)); }

float3 F_Schlick(float3 f0, float dotVH) {
    float f = exp2((-5.55473 * dotVH - 6.98316) * dotVH);
    return f0 * (1 - f) + f;
}

float3 srgb(float3 c) {
    c = max(c, 0);
    return lerp(pow(c, 0.41666) * 1.055 - 0.055, c * 12.92, c <= 0.0031308 ? 1.0 : 0.0);
}

float4 ps(VO i, bool front : SV_IsFrontFace) : SV_Target {
    uint k = kind();
    uint fl = flags();
    float2 uv = i.uv;
    if (k == 1) {
        float mask = hasPic(7) ? T7.Sample(S7, place(7, uv)).b : 1.0;
        float a = W(33) * mask;
        float cs = cos(a), sn = sin(a);
        float2 d = uv - 0.5;
        // GLSL's mat2(c, -s, s, c) * d
        uv = float2(cs * d.x + sn * d.y, -sn * d.x + cs * d.y) + 0.5;
        uv += float2(W(31), W(32)) * mask;
    }
    float4 diffuse = float4(W(3), W(4), W(5), W(6));
    if (hasPic(0)) diffuse *= T0.Sample(S0, place(0, uv));
    if ((fl & 32) != 0) {
        if (k == 1) diffuse.rgb *= i.col.rgb;
        else diffuse *= i.col;
    }
    if (W(13) > 0 && diffuse.a < W(13)) discard;
    float3 n = normalize(i.n);
    if (more.y == 2 && !front) n = -n;
    if ((fl & 8) != 0) n = -n;
    float3 emissive = W3(23);
    if (hasPic(5)) emissive *= T5.Sample(S5, place(5, uv)).rgb;
    float3 L = normalize(keyDir.xyz);
    float3 hemi = lerp(ground.rgb, sky.rgb, 0.5 * dot(n, normalize(skyDir.xyz)) + 0.5);
    float3 irr = ambient.rgb + hemi;
    float3 v = normalize(-i.vpos);
    float3 col;
    if (k == 1) {
        float3 shade = W3(7);
        if (hasPic(1)) shade *= T1.Sample(S1, place(1, uv)).rgb;
        if ((fl & 32) != 0) shade *= i.col.rgb;
        float shift = W(10);
        if (hasPic(2)) shift += T2.Sample(S2, place(2, uv)).r * W(12);
        float toony = W(11);
        float dotNL = clamp(dot(n, L), -1, 1);
        float shading = linearstep(-1 + toony, 1 - toony, dotNL + shift);
        float3 direct = keyColor.rgb * (lerp(shade, diffuse.rgb, shading) / PI);
        if ((fl & 64) != 0) direct = min(direct, diffuse.rgb);
        float3 spec = keyColor.rgb + irr;
        col = direct + irr * diffuse.rgb / PI;
        spec /= PI;
        float3 rimMix = lerp(float3(1, 1, 1), spec, W(19));
        float3 rim = W3(14) * pow(max(saturate(1 - dot(v, n) + W(17)), 1e-7), W(18));
        if (hasPic(4)) {
            float3 x = normalize(float3(v.z, 0, -v.x));
            float3 y = cross(v, x);
            float2 su = 0.5 + 0.5 * float2(dot(x, n), -dot(y, n));
            rim += W3(20) * T4.Sample(S4, place(4, su)).rgb;
        }
        if (hasPic(3)) rim *= T3.Sample(S3, place(3, uv)).rgb;
        col += rimMix * rim + emissive;
        if ((fl & 8) != 0) col = W3(26) * lerp(float3(1, 1, 1), col, W(30));
    } else if (k == 2) {
        col = diffuse.rgb;
    } else if (k == 3) {
        float x = dot(n, L) * 0.5 + 0.5;
        float fw = fwidth(x) * 0.5;
        float3 g = lerp(float3(0.7, 0.7, 0.7), float3(1, 1, 1), smoothstep(0.7 - fw, 0.7 + fw, x));
        col = (g * keyColor.rgb + irr) * diffuse.rgb / PI + emissive;
    } else {
        float rough = min(max(W(7), 0.0525), 1);
        float metal = W(8);
        float3 albedo = diffuse.rgb * (1 - metal);
        float3 f0 = lerp(float3(0.04, 0.04, 0.04), diffuse.rgb, metal);
        float dotNL = saturate(dot(n, L));
        float3 h = normalize(L + v);
        float dotNV = saturate(dot(n, v)), dotNH = saturate(dot(n, h)), dotVH = saturate(dot(v, h));
        float a2 = rough * rough * rough * rough;
        float gv = dotNL * sqrt(a2 + (1 - a2) * dotNV * dotNV);
        float gl = dotNV * sqrt(a2 + (1 - a2) * dotNL * dotNL);
        float vis = 0.5 / max(gv + gl, 1e-6);
        float dd = dotNH * dotNH * (a2 - 1) + 1;
        float d = a2 / (PI * dd * dd);
        float3 spec = F_Schlick(f0, dotVH) * vis * d;
        col = dotNL * keyColor.rgb * (albedo / PI + spec) + irr * albedo / PI + emissive;
    }
    float alpha = (fl & 1) != 0 ? diffuse.a : 1.0;
    return float4(srgb(col), saturate(alpha));
}
"#;

unsafe fn compile(entry: &[u8], target: &[u8]) -> R<ID3DBlob> {
    let mut code = None;
    let mut err = None;
    let r = D3DCompile(SHADER.as_ptr().cast(), SHADER.len(), PCSTR::null(), None, None, PCSTR(entry.as_ptr()), PCSTR(target.as_ptr()), D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &mut code, Some(&mut err));
    if let Err(e) = r {
        let msg = err.map(|b: ID3DBlob| String::from_utf8_lossy(std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize())).into_owned()).unwrap_or_default();
        return Err(windows::core::Error::new(e.code(), format!("avatar shader: {msg}")));
    }
    some(code)
}

unsafe fn blob(b: &ID3DBlob) -> &[u8] {
    std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize())
}

/// The constants of a frame.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FrameC {
    proj: [[f32; 4]; 4],
    key: [f32; 4],
    key_dir: [f32; 4],
    ambient: [f32; 4],
    sky: [f32; 4],
    ground: [f32; 4],
    sky_dir: [f32; 4],
}

/// The constants of a part (see the shader's `D`).
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct DrawC {
    mv: [[f32; 4]; 4],
    unbind: [[f32; 4]; 4],
    bind: [[f32; 4]; 4],
    nm: [[f32; 4]; 3],
    has: [u32; 4],
    at: [u32; 4],
    more: [u32; 4],
    w: [[f32; 4]; 9],
    tx: [[f32; 4]; 16],
}

/// A buffer the shaders read by index.
struct Buf {
    buf: ID3D11Buffer,
    srv: ID3D11ShaderResourceView,
    /// how many elements it holds
    len: usize,
}

/// A geometry on the card.
struct Mesh {
    pos: Buf,
    normal: Option<Buf>,
    uv: Option<Buf>,
    joints: Option<Buf>,
    weights: Option<Buf>,
    color: Option<Buf>,
    morph_pos: Option<Buf>,
    morph_normal: Option<Buf>,
    index: ID3D11Buffer,
    points: u32,
    morphs: u32,
    corners: u32,
}

/// A picture on the card: its view (with its smaller copies) and how it repeats.
struct Pic {
    srv: ID3D11ShaderResourceView,
    wrap: [u32; 2],
}

/// Where a picture is drawn: multisampled with its depth, then resolved into `out` (what the compositor takes).
struct Target {
    w: u32,
    h: u32,
    ms: Option<(ID3D11Texture2D, ID3D11RenderTargetView)>,
    depth: ID3D11DepthStencilView,
    out: (ID3D11Texture2D, ID3D11RenderTargetView, ID3D11ShaderResourceView),
}

/// What `Avatar3d::poll` found.
pub enum Poll {
    /// nothing new
    Same,
    /// a new picture, in this texture (its view, size)
    Drawn(ID3D11Texture2D, ID3D11ShaderResourceView, u32, u32),
    /// the avatar is gone (its pictures come the other way again, if at all)
    Gone,
}

pub struct Avatar3d {
    vs: ID3D11VertexShader,
    ps: ID3D11PixelShader,
    cbf: ID3D11Buffer,
    cbd: ID3D11Buffer,
    /// by how a picture repeats across × 3 + down
    samplers: Vec<ID3D11SamplerState>,
    /// by side drawn (0 front, 1 back, 2 both) × 2 + whether the mesh is mirrored
    raster: Vec<ID3D11RasterizerState>,
    /// by test + 2 × write
    depth: Vec<ID3D11DepthStencilState>,
    blend: ID3D11BlendState,
    /// for what a geometry lacks: elements of 8, 12 and 16 bytes
    dummy: [Buf; 3],
    white: ID3D11ShaderResourceView,
    samples: u32,
    model: u64,
    meshes: HashMap<u32, Mesh>,
    pics: HashMap<u32, Pic>,
    /// how many of the store's geometries and pictures are on the card
    taken: (usize, usize),
    target: Option<Target>,
    bones: Option<Buf>,
    morph: Option<Buf>,
    seq: u64,
    had: bool,
}

unsafe fn sbuf<T: Copy>(dev: &ID3D11Device, data: &[T], len: usize, dynamic: bool) -> R<Buf> {
    let stride = std::mem::size_of::<T>() as u32;
    let len = len.max(data.len()).max(1);
    let d = D3D11_BUFFER_DESC {
        ByteWidth: stride * len as u32,
        Usage: if dynamic { D3D11_USAGE_DYNAMIC } else { D3D11_USAGE_DEFAULT },
        BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
        CPUAccessFlags: if dynamic { D3D11_CPU_ACCESS_WRITE.0 as u32 } else { 0 },
        MiscFlags: D3D11_RESOURCE_MISC_BUFFER_STRUCTURED.0 as u32,
        StructureByteStride: stride,
    };
    let mut b = None;
    if data.len() == len {
        let init = D3D11_SUBRESOURCE_DATA { pSysMem: data.as_ptr().cast(), ..Default::default() };
        dev.CreateBuffer(&d, Some(&init), Some(&mut b))?;
    } else {
        dev.CreateBuffer(&d, None, Some(&mut b))?;
    }
    let buf = some(b)?;
    let mut srv = None;
    dev.CreateShaderResourceView(&buf, None, Some(&mut srv))?;
    Ok(Buf { buf, srv: some(srv)?, len })
}

/// Numbers as elements of `N` of them (`[f32; 3]` from three at a time).
fn chunks<const N: usize>(v: &[f32]) -> Vec<[f32; N]> {
    v.chunks_exact(N).map(|c| c.try_into().unwrap()).collect()
}

/// a·b, both 4×4 column after column (as three.js holds them)
fn mul(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut o = [0f32; 16];
    for c in 0..4 {
        for r in 0..4 {
            o[c * 4 + r] = (0..4).map(|k| a[k * 4 + r] * b[c * 4 + k]).sum();
        }
    }
    o
}

fn cols(m: &[f32; 16]) -> [[f32; 4]; 4] {
    [[m[0], m[1], m[2], m[3]], [m[4], m[5], m[6], m[7]], [m[8], m[9], m[10], m[11]], [m[12], m[13], m[14], m[15]]]
}

fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// The matrix normals are turned by (the inverse of `m`'s turning part, transposed, as three.js's normalMatrix),
/// column after column, and its determinant (below 0: the mesh is mirrored).
fn normal_matrix(m: &[f32; 16]) -> ([[f32; 4]; 3], f32) {
    let (a, b, c) = ([m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]);
    let (bc, ca, ab) = (cross(b, c), cross(c, a), cross(a, b));
    let det = dot(a, bc);
    let k = if det.abs() > 1e-20 { 1.0 / det } else { 0.0 };
    let f = |v: [f32; 3]| [v[0] * k, v[1] * k, v[2] * k, 0.0];
    ([f(bc), f(ca), f(ab)], det)
}

/// `d` turned by the view (a direction), made one long.
fn turn(view: &[f32; 16], d: [f32; 3]) -> [f32; 4] {
    let v = [view[0] * d[0] + view[4] * d[1] + view[8] * d[2], view[1] * d[0] + view[5] * d[1] + view[9] * d[2], view[2] * d[0] + view[6] * d[1] + view[10] * d[2]];
    let l = dot(v, v).sqrt();
    if l > 0.0 {
        [v[0] / l, v[1] / l, v[2] / l, 0.0]
    } else {
        [0.0, 1.0, 0.0, 0.0]
    }
}

fn c4(v: [f32; 3]) -> [f32; 4] {
    [v[0], v[1], v[2], 0.0]
}

impl Avatar3d {
    pub unsafe fn new(dev: &ID3D11Device) -> R<Avatar3d> {
        let (vsb, psb) = (compile(b"vs\0", b"vs_5_0\0")?, compile(b"ps\0", b"ps_5_0\0")?);
        let mut vs = None;
        dev.CreateVertexShader(blob(&vsb), None, Some(&mut vs))?;
        let mut ps = None;
        dev.CreatePixelShader(blob(&psb), None, Some(&mut ps))?;
        let cbuf = |size: usize| -> R<ID3D11Buffer> {
            let d = D3D11_BUFFER_DESC { ByteWidth: size as u32, Usage: D3D11_USAGE_DEFAULT, BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32, ..Default::default() };
            let mut b = None;
            dev.CreateBuffer(&d, None, Some(&mut b))?;
            some(b)
        };
        let (cbf, cbd) = (cbuf(std::mem::size_of::<FrameC>())?, cbuf(std::mem::size_of::<DrawC>())?);
        let modes = [D3D11_TEXTURE_ADDRESS_WRAP, D3D11_TEXTURE_ADDRESS_CLAMP, D3D11_TEXTURE_ADDRESS_MIRROR];
        let mut samplers = Vec::new();
        for u in modes {
            for v in modes {
                let d = D3D11_SAMPLER_DESC {
                    Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                    AddressU: u,
                    AddressV: v,
                    AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                    ComparisonFunc: D3D11_COMPARISON_NEVER,
                    MaxLOD: f32::MAX,
                    ..Default::default()
                };
                let mut s = None;
                dev.CreateSamplerState(&d, Some(&mut s))?;
                samplers.push(some(s)?);
            }
        }
        let mut raster = Vec::new();
        for cull in [D3D11_CULL_BACK, D3D11_CULL_FRONT, D3D11_CULL_NONE] {
            for mirrored in [false, true] {
                let d = D3D11_RASTERIZER_DESC {
                    FillMode: D3D11_FILL_SOLID,
                    CullMode: cull,
                    // WebGL's front faces go anticlockwise on the screen (clockwise when the mesh is mirrored)
                    FrontCounterClockwise: (!mirrored).into(),
                    DepthClipEnable: true.into(),
                    MultisampleEnable: true.into(),
                    ..Default::default()
                };
                let mut r = None;
                dev.CreateRasterizerState(&d, Some(&mut r))?;
                raster.push(some(r)?);
            }
        }
        let mut depth = Vec::new();
        for write in [false, true] {
            for test in [false, true] {
                let d = D3D11_DEPTH_STENCIL_DESC {
                    DepthEnable: (test || write).into(),
                    DepthWriteMask: if write { D3D11_DEPTH_WRITE_MASK_ALL } else { D3D11_DEPTH_WRITE_MASK_ZERO },
                    DepthFunc: if test { D3D11_COMPARISON_LESS_EQUAL } else { D3D11_COMPARISON_ALWAYS },
                    ..Default::default()
                };
                let mut s = None;
                dev.CreateDepthStencilState(&d, Some(&mut s))?;
                depth.push(some(s)?);
            }
        }
        let mut bd = D3D11_BLEND_DESC::default();
        bd.RenderTarget[0] = D3D11_RENDER_TARGET_BLEND_DESC {
            BlendEnable: true.into(),
            SrcBlend: D3D11_BLEND_SRC_ALPHA,
            DestBlend: D3D11_BLEND_INV_SRC_ALPHA,
            BlendOp: D3D11_BLEND_OP_ADD,
            SrcBlendAlpha: D3D11_BLEND_ONE,
            DestBlendAlpha: D3D11_BLEND_INV_SRC_ALPHA,
            BlendOpAlpha: D3D11_BLEND_OP_ADD,
            RenderTargetWriteMask: D3D11_COLOR_WRITE_ENABLE_ALL.0 as u8,
        };
        let mut blend = None;
        dev.CreateBlendState(&bd, Some(&mut blend))?;
        let dummy = [sbuf(dev, &[[0f32; 2]], 1, false)?, sbuf(dev, &[[0f32; 3]], 1, false)?, sbuf(dev, &[[0f32; 4]], 1, false)?];
        let mut t = None;
        let td = D3D11_TEXTURE2D_DESC {
            Width: 1,
            Height: 1,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_R8G8B8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
            ..Default::default()
        };
        let px = [255u8; 4];
        let init = D3D11_SUBRESOURCE_DATA { pSysMem: px.as_ptr().cast(), SysMemPitch: 4, SysMemSlicePitch: 4 };
        dev.CreateTexture2D(&td, Some(&init), Some(&mut t))?;
        let mut white = None;
        dev.CreateShaderResourceView(&some(t)?, None, Some(&mut white))?;
        let samples = match dev.CheckMultisampleQualityLevels(DXGI_FORMAT_R8G8B8A8_UNORM, 4) {
            Ok(q) if q > 0 => 4,
            _ => 1,
        };
        Ok(Avatar3d {
            vs: some(vs)?,
            ps: some(ps)?,
            cbf,
            cbd,
            samplers,
            raster,
            depth,
            blend: some(blend)?,
            dummy,
            white: some(white)?,
            samples,
            model: u64::MAX,
            meshes: HashMap::new(),
            pics: HashMap::new(),
            taken: (0, 0),
            target: None,
            bones: None,
            morph: None,
            seq: 0,
            had: false,
        })
    }

    /// Draws the newest pose, if a new one came.
    pub unsafe fn poll(&mut self, dev: &ID3D11Device, ctx: &ID3D11DeviceContext) -> Poll {
        let (frame, geos, pics) = {
            let g = pose::STORE.lock().unwrap();
            let Some(s) = g.as_ref() else { return self.gone() };
            if s.model != self.model {
                self.model = s.model;
                self.meshes.clear();
                self.pics.clear();
                self.taken = (0, 0);
            }
            let Some(f) = s.frame.clone() else { return self.gone() };
            if s.seq == self.seq {
                return Poll::Same;
            }
            self.seq = s.seq;
            let geos: Vec<Arc<Geometry>> = s.geometries[self.taken.0.min(s.geometries.len())..].to_vec();
            let pics: Vec<Arc<Picture>> = s.pictures[self.taken.1.min(s.pictures.len())..].to_vec();
            self.taken = (s.geometries.len(), s.pictures.len());
            (f, geos, pics)
        };
        for g in geos {
            match self.mesh(dev, &g) {
                Ok(m) => {
                    self.meshes.insert(g.id, m);
                }
                Err(e) => crate::elog!("avatar: a mesh not put on the card: {e}"),
            }
        }
        for p in pics {
            match self.picture(dev, ctx, &p) {
                Ok(t) => {
                    self.pics.insert(p.id, t);
                }
                Err(e) => crate::elog!("avatar: a picture not put on the card: {e}"),
            }
        }
        match self.draw(dev, ctx, &frame) {
            Ok(Some(p)) => {
                self.had = true;
                p
            }
            Ok(None) => Poll::Same,
            Err(e) => {
                crate::elog!("avatar: not drawn: {e}");
                Poll::Same
            }
        }
    }

    fn gone(&mut self) -> Poll {
        self.seq = 0;
        if std::mem::take(&mut self.had) {
            self.target = None;
            Poll::Gone
        } else {
            Poll::Same
        }
    }

    unsafe fn mesh(&self, dev: &ID3D11Device, g: &Geometry) -> R<Mesh> {
        let n = g.points as usize;
        let pos = sbuf(dev, &chunks::<3>(&g.pos), n, false)?;
        let normal = g.normal.as_ref().map(|v| sbuf(dev, &chunks::<3>(v), n, false)).transpose()?;
        let uv = g.uv.as_ref().map(|v| sbuf(dev, &chunks::<2>(v), n, false)).transpose()?;
        let (joints, weights) = match &g.skin {
            Some((j, w)) => {
                let j: Vec<[u32; 4]> = j.chunks_exact(4).map(|c| c.try_into().unwrap()).collect();
                (Some(sbuf(dev, &j, n, false)?), Some(sbuf(dev, &chunks::<4>(w), n, false)?))
            }
            None => (None, None),
        };
        let color = g.color.as_ref().map(|v| sbuf(dev, &chunks::<4>(v), n, false)).transpose()?;
        let (morph_pos, morph_normal) = if g.morphs > 0 {
            let p = sbuf(dev, &chunks::<3>(&g.morph_pos), n * g.morphs as usize, false)?;
            let m = g.morph_normal.as_ref().map(|v| sbuf(dev, &chunks::<3>(v), n * g.morphs as usize, false)).transpose()?;
            (Some(p), m)
        } else {
            (None, None)
        };
        let corners = g.index.len().max(1);
        let d = D3D11_BUFFER_DESC { ByteWidth: (corners * 4) as u32, Usage: D3D11_USAGE_DEFAULT, BindFlags: D3D11_BIND_INDEX_BUFFER.0 as u32, ..Default::default() };
        let zero = [0u32];
        let data: &[u32] = if g.index.is_empty() { &zero } else { &g.index };
        let init = D3D11_SUBRESOURCE_DATA { pSysMem: data.as_ptr().cast(), ..Default::default() };
        let mut ib = None;
        dev.CreateBuffer(&d, Some(&init), Some(&mut ib))?;
        Ok(Mesh { pos, normal, uv, joints, weights, color, morph_pos, morph_normal, index: some(ib)?, points: g.points, morphs: g.morphs, corners: g.index.len() as u32 })
    }

    unsafe fn picture(&self, dev: &ID3D11Device, ctx: &ID3D11DeviceContext, p: &Picture) -> R<Pic> {
        // with its smaller copies, made on the card (WebGL's mipmaps): in linear light for an sRGB one
        let d = D3D11_TEXTURE2D_DESC {
            Width: p.w,
            Height: p.h,
            MipLevels: 0,
            ArraySize: 1,
            Format: DXGI_FORMAT_R8G8B8A8_TYPELESS,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: D3D11_RESOURCE_MISC_GENERATE_MIPS.0 as u32,
        };
        let mut t = None;
        dev.CreateTexture2D(&d, None, Some(&mut t))?;
        let t = some(t)?;
        ctx.UpdateSubresource(&t, 0, None, p.px.as_ptr().cast(), p.w * 4, 0);
        let mut sd = D3D11_SHADER_RESOURCE_VIEW_DESC {
            Format: if p.srgb { DXGI_FORMAT_R8G8B8A8_UNORM_SRGB } else { DXGI_FORMAT_R8G8B8A8_UNORM },
            ViewDimension: D3D11_SRV_DIMENSION_TEXTURE2D,
            ..Default::default()
        };
        sd.Anonymous.Texture2D = D3D11_TEX2D_SRV { MostDetailedMip: 0, MipLevels: u32::MAX };
        let mut srv = None;
        dev.CreateShaderResourceView(&t, Some(&sd), Some(&mut srv))?;
        let srv = some(srv)?;
        ctx.GenerateMips(&srv);
        Ok(Pic { srv, wrap: p.wrap })
    }

    unsafe fn target(&mut self, dev: &ID3D11Device, w: u32, h: u32) -> R<()> {
        if self.target.as_ref().is_some_and(|t| t.w == w && t.h == h) {
            return Ok(());
        }
        self.target = None;
        let tex = |count: u32, format: DXGI_FORMAT, bind: i32| -> R<ID3D11Texture2D> {
            let d = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: format,
                SampleDesc: DXGI_SAMPLE_DESC { Count: count, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: bind as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut t = None;
            dev.CreateTexture2D(&d, None, Some(&mut t))?;
            some(t)
        };
        let rtv = |t: &ID3D11Texture2D| -> R<ID3D11RenderTargetView> {
            let mut v = None;
            dev.CreateRenderTargetView(t, None, Some(&mut v))?;
            some(v)
        };
        let out = tex(1, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)?;
        let mut srv = None;
        dev.CreateShaderResourceView(&out, None, Some(&mut srv))?;
        let out_rtv = rtv(&out)?;
        let ms = if self.samples > 1 {
            let t = tex(self.samples, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET.0)?;
            let v = rtv(&t)?;
            Some((t, v))
        } else {
            None
        };
        let dt = tex(self.samples, DXGI_FORMAT_D32_FLOAT, D3D11_BIND_DEPTH_STENCIL.0)?;
        let mut dsv = None;
        dev.CreateDepthStencilView(&dt, None, Some(&mut dsv))?;
        self.target = Some(Target { w, h, ms, depth: some(dsv)?, out: (out, out_rtv, some(srv)?) });
        Ok(())
    }

    /// A buffer the frame's numbers go into, `len` elements at least (`slot` kept for the next frames).
    unsafe fn fill<T: Copy>(dev: &ID3D11Device, ctx: &ID3D11DeviceContext, slot: &mut Option<Buf>, data: &[T]) -> R<()> {
        if slot.as_ref().is_none_or(|b| b.len < data.len()) {
            *slot = Some(sbuf::<T>(dev, &[], data.len().next_power_of_two().max(64), true)?);
        }
        let b = slot.as_ref().unwrap();
        if !data.is_empty() {
            let mut m = D3D11_MAPPED_SUBRESOURCE::default();
            ctx.Map(&b.buf, 0, D3D11_MAP_WRITE_DISCARD, 0, Some(&mut m))?;
            std::ptr::copy_nonoverlapping(data.as_ptr(), m.pData.cast::<T>(), data.len());
            ctx.Unmap(&b.buf, 0);
        }
        Ok(())
    }

    unsafe fn draw(&mut self, dev: &ID3D11Device, ctx: &ID3D11DeviceContext, f: &Frame) -> R<Option<Poll>> {
        self.target(dev, f.w, f.h)?;
        // the bones of every skeleton, one after another (four columns each), and where each skeleton starts
        let mut bones: Vec<[f32; 4]> = Vec::new();
        let mut first = Vec::with_capacity(f.skeletons.len());
        for s in &f.skeletons {
            first.push((bones.len() / 4) as u32);
            bones.extend(chunks::<4>(s));
        }
        // the morph targets each mesh uses now (which, how much), one mesh after another
        let mut morph: Vec<[f32; 2]> = Vec::new();
        let mut used = Vec::with_capacity(f.draws.len());
        for d in &f.draws {
            let at = morph.len() as u32;
            let n = self.meshes.get(&d.geometry).map_or(0, |m| m.morphs as usize);
            for (i, &w) in d.morph.iter().enumerate().take(n) {
                if w.abs() > 1e-4 {
                    morph.push([i as f32, w]);
                }
            }
            used.push((at, morph.len() as u32 - at));
        }
        Self::fill(dev, ctx, &mut self.bones, &bones)?;
        Self::fill(dev, ctx, &mut self.morph, &morph)?;
        let t = self.target.as_ref().unwrap();
        let rtv = t.ms.as_ref().map_or(&t.out.1, |m| &m.1);
        let bg = f.background.map(|c| [c[0], c[1], c[2], 1.0]).unwrap_or([0.0; 4]);
        ctx.ClearRenderTargetView(rtv, &bg);
        ctx.ClearDepthStencilView(&t.depth, D3D11_CLEAR_DEPTH.0 as u32, 1.0, 0);
        ctx.OMSetRenderTargets(Some(&[Some(rtv.clone())]), &t.depth);
        let vp = D3D11_VIEWPORT { TopLeftX: 0.0, TopLeftY: 0.0, Width: f.w as f32, Height: f.h as f32, MinDepth: 0.0, MaxDepth: 1.0 };
        ctx.RSSetViewports(Some(&[vp]));
        ctx.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx.IASetInputLayout(None);
        ctx.VSSetShader(&self.vs, None);
        ctx.PSSetShader(&self.ps, None);
        let cbs = [Some(self.cbf.clone()), Some(self.cbd.clone())];
        ctx.VSSetConstantBuffers(0, Some(&cbs));
        ctx.PSSetConstantBuffers(0, Some(&cbs));
        let l = &f.lights;
        let fc = FrameC {
            proj: cols(&f.proj),
            key: c4(l.key),
            key_dir: turn(&f.view, l.key_dir),
            ambient: c4(l.ambient),
            sky: c4(l.sky),
            ground: c4(l.ground),
            sky_dir: turn(&f.view, l.sky_dir),
        };
        ctx.UpdateSubresource(&self.cbf, 0, None, (&fc as *const FrameC).cast(), 0, 0);
        let (bones_srv, morph_srv) = (self.bones.as_ref().map(|b| b.srv.clone()), self.morph.as_ref().map(|b| b.srv.clone()));
        let mut last_draw = usize::MAX;
        let mut dc = DrawC::default();
        let mut mirrored = false;
        for (di, pi) in pose::order(f) {
            let d = &f.draws[di];
            let Some(mesh) = self.meshes.get(&d.geometry) else { continue };
            let (start, count, mi) = d.parts[pi];
            if start >= mesh.corners {
                continue;
            }
            let count = count.min(mesh.corners - start) / 3 * 3;
            if count == 0 {
                continue;
            }
            let m = &f.materials[mi as usize];
            if di != last_draw {
                last_draw = di;
                let mv = mul(&f.view, &d.world);
                let (nm, det) = normal_matrix(&mv);
                mirrored = det < 0.0;
                let skinned = d.skeleton.is_some() && mesh.joints.is_some();
                dc.mv = cols(&mv);
                dc.unbind = cols(&d.unbind);
                dc.bind = cols(&d.bind);
                dc.nm = nm;
                dc.has = [mesh.normal.is_some() as u32, mesh.uv.is_some() as u32, skinned as u32, mesh.color.is_some() as u32];
                let (mat, mn) = used[di];
                dc.at = [d.skeleton.map_or(0, |k| first[k as usize]), mn, mat, mesh.points];
                let srvs = [
                    Some(mesh.pos.srv.clone()),
                    Some(mesh.normal.as_ref().unwrap_or(&self.dummy[1]).srv.clone()),
                    Some(mesh.uv.as_ref().unwrap_or(&self.dummy[0]).srv.clone()),
                    Some(mesh.joints.as_ref().unwrap_or(&self.dummy[2]).srv.clone()),
                    Some(mesh.weights.as_ref().unwrap_or(&self.dummy[2]).srv.clone()),
                    Some(mesh.color.as_ref().unwrap_or(&self.dummy[2]).srv.clone()),
                    Some(mesh.morph_pos.as_ref().unwrap_or(&self.dummy[1]).srv.clone()),
                    Some(mesh.morph_normal.as_ref().unwrap_or(&self.dummy[1]).srv.clone()),
                    bones_srv.clone(),
                    morph_srv.clone(),
                ];
                ctx.VSSetShaderResources(0, Some(&srvs));
                ctx.IASetIndexBuffer(&mesh.index, DXGI_FORMAT_R32_UINT, 0);
            }
            dc.more[0] = (mesh.morph_normal.is_some() && dc.at[1] > 0) as u32;
            for (k, v) in m.words.chunks_exact(4).enumerate() {
                dc.w[k] = [v[0], v[1], v[2], v[3]];
            }
            let mut tex: [Option<ID3D11ShaderResourceView>; 8] = Default::default();
            let mut smp: [Option<ID3D11SamplerState>; 8] = Default::default();
            for (i, (id, t)) in m.pictures.iter().enumerate() {
                let p = (*id != 0).then(|| self.pics.get(id)).flatten();
                dc.tx[i * 2] = [t[0], t[1], t[2], t[3]];
                dc.tx[i * 2 + 1] = [t[4], t[5], p.is_some() as u32 as f32, 0.0];
                tex[i] = Some(p.map_or(&self.white, |p| &p.srv).clone());
                smp[i] = Some(self.samplers[p.map_or(0, |p| (p.wrap[0] * 3 + p.wrap[1]) as usize)].clone());
            }
            ctx.VSSetShaderResources(10, Some(&tex));
            ctx.PSSetShaderResources(10, Some(&tex));
            ctx.VSSetSamplers(0, Some(&smp));
            ctx.PSSetSamplers(0, Some(&smp));
            let fl = m.flags();
            let (test, write) = (fl & pose::F_DEPTH_TEST != 0, fl & pose::F_DEPTH_WRITE != 0);
            ctx.OMSetDepthStencilState(&self.depth[test as usize + 2 * write as usize], 0);
            let transparent = fl & pose::F_TRANSPARENT != 0;
            ctx.OMSetBlendState(if transparent { Some(&self.blend) } else { None }, None, 0xFFFF_FFFF);
            // three.js draws a transparent part seen from both sides in two goes: its back, then its front
            let sides: &[u32] = match m.side() {
                2 if transparent => &[1, 0],
                0 => &[0],
                1 => &[1],
                _ => &[2],
            };
            for &side in sides {
                dc.more[1] = side;
                ctx.UpdateSubresource(&self.cbd, 0, None, (&dc as *const DrawC).cast(), 0, 0);
                ctx.RSSetState(&self.raster[side as usize * 2 + mirrored as usize]);
                ctx.DrawIndexed(count, start, 0);
            }
        }
        if let Some((ms, _)) = &t.ms {
            ctx.ResolveSubresource(&t.out.0, 0, ms, 0, DXGI_FORMAT_R8G8B8A8_UNORM);
        }
        // what the compositor does not set itself, as it was
        ctx.OMSetRenderTargets(None, None);
        ctx.OMSetDepthStencilState(None, 0);
        ctx.OMSetBlendState(None, None, 0xFFFF_FFFF);
        ctx.VSSetShaderResources(0, Some(&[const { None }; 18]));
        ctx.PSSetShaderResources(0, Some(&[const { None }; 18]));
        ctx.VSSetConstantBuffers(0, Some(&[None, None]));
        ctx.PSSetConstantBuffers(1, Some(&[None]));
        Ok(Some(Poll::Drawn(t.out.0.clone(), t.out.2.clone(), t.w, t.h)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shaders_compile() {
        unsafe {
            compile(b"vs\0", b"vs_5_0\0").unwrap();
            compile(b"ps\0", b"ps_5_0\0").unwrap();
        }
    }

    #[test]
    fn the_normal_matrix_undoes_a_stretch() {
        // stretched twice along x and mirrored along z: normals shrink along x, and the mesh is mirrored
        let m = [2.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, 5.0, 6.0, 7.0, 1.0];
        let (n, det) = normal_matrix(&m);
        assert!(det < 0.0);
        assert_eq!(n[0][0], 0.5);
        assert_eq!(n[1][1], 1.0);
        assert_eq!(n[2][2], -1.0);
        let i = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];
        assert_eq!(mul(&m, &i), m);
        // a move after a turn: the move stays as it is
        let mv = mul(&[1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 2.0, 3.0, 1.0], &m);
        assert_eq!(&mv[12..15], &[6.0, 8.0, 10.0]);
    }
}
