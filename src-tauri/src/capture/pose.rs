//! A 3D avatar drawn by the app itself on the graphics card (see `avatar_gpu`), as the VTuber tab poses it.
//!
//! The webview still loads the model and moves it (the tracking, the expressions, the swinging hair: three.js and
//! three-vrm), but no longer draws it for the run: it sends the model once (each mesh's geometry and each picture its
//! materials use) and then, for each picture, only what changed: the camera, the lights, the bones, the expressions'
//! weights and the materials' settings, a few kilobytes. Its pictures used to come whole (drawn by WebGL, read back
//! from the graphics card, sent over the socket and put on the card again), most of the processor time a run with the
//! avatar took.
//!
//! Each binary message on the `/avatar3d` socket starts with its kind (u32, little-endian, as everything after it):
//! - 0: forget the model (another one, or none: the run takes the avatar's pictures again);
//! - 1: a geometry (see `geometry`);
//! - 2: a picture a material uses (see `picture`);
//! - 3: a picture to draw (see `frame`).

use std::sync::{Arc, Mutex};

/// A mesh's shape as three.js holds it, in its own space: its points, normals, texture places, the bones each point
/// follows (four, with their weights), its colours, its triangles and its morph targets (each one's moves of every
/// point, and of every normal when it has them).
#[derive(Debug, Default)]
pub struct Geometry {
    pub id: u32,
    pub points: u32,
    pub pos: Vec<f32>,
    pub normal: Option<Vec<f32>>,
    pub uv: Option<Vec<f32>>,
    pub skin: Option<(Vec<u32>, Vec<f32>)>,
    pub color: Option<Vec<f32>>,
    pub index: Vec<u32>,
    pub morphs: u32,
    pub morph_pos: Vec<f32>,
    pub morph_normal: Option<Vec<f32>>,
}

/// A material's picture: RGBA, its rows as WebGL takes them (the first at the texture's top, v = 0), whether its
/// colours are sRGB, and how it repeats past its edges across and down (0: repeated, 1: clamped, 2: mirrored).
#[derive(Debug, Default)]
pub struct Picture {
    pub id: u32,
    pub w: u32,
    pub h: u32,
    pub srgb: bool,
    pub wrap: [u32; 2],
    pub px: Vec<u8>,
}

/// The material's numbers (see `Material`): how many there are.
pub const MATERIAL_WORDS: usize = 36;
/// Its pictures: the colour, MToon's shade, shading shift, rim and matcap, the glow, the outline's width and the UV
/// animation's mask.
pub const MATERIAL_PICTURES: usize = 8;

/// How a part is drawn: `kind` (0 lit as three.js's standard materials are, without their shine; 1 MToon; 2 unlit; 3
/// three.js's toon), its flags (see `F_*`) and its numbers as the shader takes them, and its pictures (a picture's id,
/// 0: none, with its texture transform: u′ = a·u + c·v + e, v′ = b·u + d·v + f).
#[derive(Debug, Clone)]
pub struct Material {
    pub words: [f32; MATERIAL_WORDS],
    pub pictures: [(u32, [f32; 6]); MATERIAL_PICTURES],
}

/// The material's words that are not numbers (their bits are u32s): its kind, flags (`F_*`; and 8: an outline, 16:
/// its width on the screen, 32: the points' colours used, 64: a VRM 0.x's shade, no lighter than its colour), side and
/// its place in three.js's order.
pub const W_FLAGS: usize = 1;
pub const W_SIDE: usize = 2;
pub const W_ORDER: usize = 35;

pub const F_TRANSPARENT: u32 = 1;
pub const F_DEPTH_WRITE: u32 = 2;
pub const F_DEPTH_TEST: u32 = 4;

impl Material {
    pub fn flags(&self) -> u32 {
        self.words[W_FLAGS].to_bits()
    }
    /// 0: its front drawn, 1: its back, 2: both
    pub fn side(&self) -> u32 {
        self.words[W_SIDE].to_bits()
    }
    /// three.js's id for it (the order opaque parts are drawn in)
    pub fn order(&self) -> u32 {
        self.words[W_ORDER].to_bits()
    }
}

/// One mesh to draw: its geometry, the skeleton it follows (by its place in the frame; none: it follows no bones), its
/// matrices (column after column: its world's, and for a skinned one three.js's bind matrix and its inverse), the
/// weights of its morph targets, and its parts (where in its triangles' list, how many points, which material). Its
/// place in three.js's order: its render order, how far it is (view depth) and its id.
#[derive(Debug, Clone)]
pub struct Draw {
    pub geometry: u32,
    pub skeleton: Option<u32>,
    pub world: [f32; 16],
    pub bind: [f32; 16],
    pub unbind: [f32; 16],
    pub render_order: f32,
    pub depth: f32,
    pub id: u32,
    pub morph: Vec<f32>,
    pub parts: Vec<(u32, u32, u32)>,
}

/// The lights (linear colours times their strength; directions towards the light, in the world): one directional,
/// the ambient one and the hemisphere's sky and ground.
#[derive(Debug, Clone, Default)]
pub struct Lights {
    pub key: [f32; 3],
    pub key_dir: [f32; 3],
    pub ambient: [f32; 3],
    pub sky: [f32; 3],
    pub ground: [f32; 3],
    pub sky_dir: [f32; 3],
}

/// A picture to draw: its size, the colour behind the avatar (sRGB, 0…1; none: transparent), the camera's view and
/// projection matrices (three.js's, column after column), the lights, each skeleton's bone matrices (each bone's
/// world matrix times its inverse at rest, 16 numbers a bone), the materials and the meshes.
#[derive(Debug, Clone, Default)]
pub struct Frame {
    pub w: u32,
    pub h: u32,
    pub background: Option<[f32; 3]>,
    pub view: [f32; 16],
    pub proj: [f32; 16],
    pub lights: Lights,
    pub skeletons: Vec<Vec<f32>>,
    pub materials: Vec<Material>,
    pub draws: Vec<Draw>,
}

/// What came: the model (its geometries and pictures, in order; `model` changes when it is forgotten) and the latest
/// picture to draw (`seq` counts them).
#[derive(Default)]
pub struct Store {
    pub model: u64,
    pub geometries: Vec<Arc<Geometry>>,
    pub pictures: Vec<Arc<Picture>>,
    pub frame: Option<Arc<Frame>>,
    pub seq: u64,
}

pub static STORE: Mutex<Option<Store>> = Mutex::new(None);

/// Whether a 3D avatar is being posed for the run (its pictures then come from `frame`, not the webview).
pub fn active() -> bool {
    STORE.lock().unwrap().as_ref().is_some_and(|s| s.frame.is_some())
}

/// A message from the socket (see the module's doc). Whether it made sense.
pub fn take(m: &[u8]) -> bool {
    let mut r = Reader { b: m, at: 0 };
    let Some(kind) = r.u32() else { return false };
    let mut g = STORE.lock().unwrap();
    let s = g.get_or_insert_with(Store::default);
    match kind {
        0 => {
            *s = Store { model: s.model + 1, seq: s.seq, ..Default::default() };
            true
        }
        1 => match geometry(&mut r) {
            Some(x) => {
                s.geometries.push(Arc::new(x));
                true
            }
            None => false,
        },
        2 => match picture(&mut r) {
            Some(x) => {
                s.pictures.push(Arc::new(x));
                true
            }
            None => false,
        },
        3 => match frame(&mut r) {
            Some(f) => {
                s.frame = Some(Arc::new(f));
                s.seq += 1;
                drop(g);
                super::count_avatar_frame();
                true
            }
            None => false,
        },
        _ => false,
    }
}

/// Forgets the model (the run ended or the webview went).
pub fn clear() {
    let mut g = STORE.lock().unwrap();
    if let Some(s) = g.as_mut() {
        *s = Store { model: s.model + 1, seq: s.seq, ..Default::default() };
    }
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn bytes(&mut self, n: usize) -> Option<&[u8]> {
        let end = self.at.checked_add(n)?;
        let s = self.b.get(self.at..end)?;
        self.at = end;
        Some(s)
    }
    fn u32(&mut self) -> Option<u32> {
        self.bytes(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn f32(&mut self) -> Option<f32> {
        self.u32().map(f32::from_bits)
    }
    fn u32s(&mut self, n: usize) -> Option<Vec<u32>> {
        let b = self.bytes(n.checked_mul(4)?)?;
        Some(b.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
    }
    fn f32s(&mut self, n: usize) -> Option<Vec<f32>> {
        let b = self.bytes(n.checked_mul(4)?)?;
        Some(b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
    }
    fn mat(&mut self) -> Option<[f32; 16]> {
        self.f32s(16)?.try_into().ok()
    }
    fn vec3(&mut self) -> Option<[f32; 3]> {
        Some([self.f32()?, self.f32()?, self.f32()?])
    }
}

/// The most points, triangle corners, morph targets and bones taken (more is not a model a person wears).
const MAX_POINTS: u32 = 4_000_000;
const MAX_MORPHS: u32 = 1024;
const MAX_BONES: u32 = 4096;

/// id, points, corners (0: none, the points taken three at a time), flags (1 normals, 2 texture places, 4 bones,
/// 8 colours), morph targets, whether they move the normals; then the points (three numbers each), the normals, the
/// places (two), the bones (four u32) and their weights (four), the colours (four), the corners (u32), each morph
/// target's moves of every point (three numbers each) and then of every normal.
fn geometry(r: &mut Reader) -> Option<Geometry> {
    let (id, points, corners, flags, morphs, morph_normals) = (r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?);
    if points == 0 || points > MAX_POINTS || corners > MAX_POINTS * 4 || morphs > MAX_MORPHS {
        return None;
    }
    let n = points as usize;
    let pos = r.f32s(n * 3)?;
    let normal = if flags & 1 != 0 { Some(r.f32s(n * 3)?) } else { None };
    let uv = if flags & 2 != 0 { Some(r.f32s(n * 2)?) } else { None };
    let skin = if flags & 4 != 0 {
        let j = r.u32s(n * 4)?;
        let w = r.f32s(n * 4)?;
        Some((j, w))
    } else {
        None
    };
    let color = if flags & 8 != 0 { Some(r.f32s(n * 4)?) } else { None };
    let mut index = if corners > 0 { r.u32s(corners as usize)? } else { (0..points).collect() };
    // a corner past the points (or a last triangle cut short) would read past the buffers on the card
    index.truncate(index.len() / 3 * 3);
    if index.iter().any(|&i| i >= points) {
        return None;
    }
    let morph_pos = r.f32s(n * 3 * morphs as usize)?;
    let morph_normal = if morph_normals != 0 && morphs > 0 { Some(r.f32s(n * 3 * morphs as usize)?) } else { None };
    Some(Geometry { id, points, pos, normal, uv, skin, color, index, morphs, morph_pos, morph_normal })
}

/// id, width, height, flags (1: sRGB), how it repeats across and down, then its RGBA.
fn picture(r: &mut Reader) -> Option<Picture> {
    let (id, w, h, flags, ws, wt) = (r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?);
    if w == 0 || h == 0 || w > 8192 || h > 8192 {
        return None;
    }
    let px = r.bytes(w as usize * h as usize * 4)?.to_vec();
    Some(Picture { id, w, h, srgb: flags & 1 != 0, wrap: [ws.min(2), wt.min(2)], px })
}

/// width, height, whether it has a background and its colour (three numbers), the view and projection matrices,
/// the lights (six times three numbers: see `Lights`), the skeletons (how many; each: its bones, their matrices),
/// the materials (how many; each `MATERIAL_WORDS` numbers then `MATERIAL_PICTURES` × (id, six numbers)) and the
/// meshes (how many; each: its geometry, its skeleton + 1 (0: none), its world, bind and unbind matrices, its render
/// order, depth and id, its morph weights (how many, then each), its parts (how many; each: first corner, corners,
/// material)).
fn frame(r: &mut Reader) -> Option<Frame> {
    let (w, h, bg) = (r.u32()?, r.u32()?, r.u32()?);
    let bgc = r.vec3()?;
    if w == 0 || h == 0 || w > 8192 || h > 8192 {
        return None;
    }
    let (view, proj) = (r.mat()?, r.mat()?);
    let lights = Lights { key: r.vec3()?, key_dir: r.vec3()?, ambient: r.vec3()?, sky: r.vec3()?, ground: r.vec3()?, sky_dir: r.vec3()? };
    let ns = r.u32()?;
    if ns > 256 {
        return None;
    }
    let mut skeletons = Vec::with_capacity(ns as usize);
    for _ in 0..ns {
        let bones = r.u32()?;
        if bones > MAX_BONES {
            return None;
        }
        skeletons.push(r.f32s(bones as usize * 16)?);
    }
    let nm = r.u32()?;
    if nm > 4096 {
        return None;
    }
    let mut materials = Vec::with_capacity(nm as usize);
    for _ in 0..nm {
        let words: [f32; MATERIAL_WORDS] = r.f32s(MATERIAL_WORDS)?.try_into().ok()?;
        let mut pictures = [(0u32, [0f32; 6]); MATERIAL_PICTURES];
        for p in pictures.iter_mut() {
            p.0 = r.u32()?;
            p.1 = r.f32s(6)?.try_into().ok()?;
        }
        materials.push(Material { words, pictures });
    }
    let nd = r.u32()?;
    if nd > 4096 {
        return None;
    }
    let mut draws = Vec::with_capacity(nd as usize);
    for _ in 0..nd {
        let geometry = r.u32()?;
        let sk = r.u32()?;
        let skeleton = sk.checked_sub(1);
        if skeleton.is_some_and(|k| k >= ns) {
            return None;
        }
        let (world, bind, unbind) = (r.mat()?, r.mat()?, r.mat()?);
        let (render_order, depth, id) = (r.f32()?, r.f32()?, r.u32()?);
        let nmorph = r.u32()?;
        if nmorph > MAX_MORPHS {
            return None;
        }
        let morph = r.f32s(nmorph as usize)?;
        let np = r.u32()?;
        if np > 4096 {
            return None;
        }
        let mut parts = Vec::with_capacity(np as usize);
        for _ in 0..np {
            let (start, count, mat) = (r.u32()?, r.u32()?, r.u32()?);
            if mat >= nm {
                return None;
            }
            parts.push((start, count, mat));
        }
        draws.push(Draw { geometry, skeleton, world, bind, unbind, render_order, depth, id, morph, parts });
    }
    Some(Frame { w, h, background: (bg != 0).then_some(bgc), view, proj, lights, skeletons, materials, draws })
}

/// The order three.js draws a frame's parts in: the opaque ones first (by render order, material, nearest first),
/// then the transparent ones (by render order, farthest first); each: its mesh's index and the part's.
pub fn order(f: &Frame) -> Vec<(usize, usize)> {
    let mut opaque = Vec::new();
    let mut clear = Vec::new();
    for (di, d) in f.draws.iter().enumerate() {
        for (pi, p) in d.parts.iter().enumerate() {
            let m = &f.materials[p.2 as usize];
            if m.flags() & F_TRANSPARENT != 0 {
                clear.push((di, pi));
            } else {
                opaque.push((di, pi));
            }
        }
    }
    let at = |x: &(usize, usize)| (&f.draws[x.0], &f.materials[f.draws[x.0].parts[x.1].2 as usize]);
    opaque.sort_by(|a, b| {
        let ((da, ma), (db, mb)) = (at(a), at(b));
        da.render_order.total_cmp(&db.render_order).then(ma.order().cmp(&mb.order())).then(da.depth.total_cmp(&db.depth)).then(da.id.cmp(&db.id))
    });
    clear.sort_by(|a, b| {
        let ((da, _), (db, _)) = (at(a), at(b));
        da.render_order.total_cmp(&db.render_order).then(db.depth.total_cmp(&da.depth)).then(da.id.cmp(&db.id))
    });
    opaque.extend(clear);
    opaque
}

#[cfg(test)]
mod tests {
    use super::*;

    struct W(Vec<u8>);
    impl W {
        fn u(&mut self, v: u32) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        fn f(&mut self, v: f32) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        fn fs(&mut self, n: usize, v: f32) -> &mut Self {
            for _ in 0..n {
                self.f(v);
            }
            self
        }
    }

    fn material(transparent: bool, order: u32) -> Vec<u8> {
        let mut w = W(Vec::new());
        w.u(1).u(if transparent { F_TRANSPARENT } else { F_DEPTH_WRITE | F_DEPTH_TEST }).u(0);
        w.fs(MATERIAL_WORDS - 4, 0.5).u(order);
        for _ in 0..MATERIAL_PICTURES {
            w.u(0).fs(6, 0.0);
        }
        w.0
    }

    fn frame_bytes() -> Vec<u8> {
        let mut w = W(Vec::new());
        w.u(3).u(64).u(32).u(0).fs(3, 0.0).fs(32, 1.0).fs(18, 0.25);
        // one skeleton of two bones
        w.u(1).u(2).fs(32, 1.0);
        // materials: opaque (three.js id 7), transparent, opaque (id 3)
        w.u(3);
        for m in [material(false, 7), material(true, 1), material(false, 3)] {
            w.0.extend(m);
        }
        // meshes: the near one skinned with all three materials, a far one with the transparent one
        w.u(2);
        w.u(10).u(1).fs(48, 1.0).f(0.0).f(2.0).u(5).u(2).f(0.0).f(1.0).u(3).u(0).u(3).u(0).u(3).u(3).u(1).u(6).u(3).u(2);
        w.u(11).u(0).fs(48, 1.0).f(0.0).f(9.0).u(6).u(0).u(1).u(0).u(3).u(1);
        w.0
    }

    #[test]
    fn a_frame_reads_back() {
        let b = frame_bytes();
        let mut r = Reader { b: &b, at: 0 };
        assert_eq!(r.u32(), Some(3));
        let f = frame(&mut r).unwrap();
        assert_eq!(r.at, b.len());
        assert_eq!((f.w, f.h, f.background), (64, 32, None));
        assert_eq!(f.skeletons.len(), 1);
        assert_eq!(f.skeletons[0].len(), 32);
        assert_eq!(f.materials.len(), 3);
        assert_eq!(f.materials[2].order(), 3);
        assert_eq!(f.draws[0].skeleton, Some(0));
        assert_eq!(f.draws[0].morph, vec![0.0, 1.0]);
        assert_eq!(f.draws[0].parts, vec![(0, 3, 0), (3, 3, 1), (6, 3, 2)]);
        assert_eq!(f.draws[1].skeleton, None);
        // opaque first, by material id (3 before 7); then the transparent ones, the far mesh's first
        assert_eq!(order(&f), vec![(0, 2), (0, 0), (1, 0), (0, 1)]);
        // cut short anywhere: refused, never read past the end
        for n in 4..b.len() {
            let mut r = Reader { b: &b[..n], at: 4 };
            assert!(frame(&mut r).is_none(), "{n}");
        }
    }

    #[test]
    fn a_geometry_reads_back() {
        let mut w = W(Vec::new());
        // three points, no corners (taken in order), normals and bones, two morph targets without normals
        w.u(9).u(3).u(0).u(1 | 4).u(2).u(0).fs(9, 1.0).fs(9, 0.0);
        for j in [0u32, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0] {
            w.u(j);
        }
        w.fs(12, 0.25).fs(18, 0.5);
        let mut r = Reader { b: &w.0, at: 0 };
        let g = geometry(&mut r).unwrap();
        assert_eq!(r.at, w.0.len());
        assert_eq!(g.index, vec![0, 1, 2]);
        assert!(g.uv.is_none() && g.normal.is_some() && g.morph_normal.is_none());
        assert_eq!(g.morph_pos.len(), 18);
        // a corner past the points: refused
        let mut w = W(Vec::new());
        w.u(9).u(3).u(3).u(0).u(0).u(0).fs(9, 1.0).u(0).u(1).u(3);
        assert!(geometry(&mut Reader { b: &w.0, at: 0 }).is_none());
    }
}
