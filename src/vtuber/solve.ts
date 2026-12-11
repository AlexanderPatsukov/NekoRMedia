// From what the camera sees (MediaPipe's face blendshapes and pose matrix, hand and body landmarks) to a pose any
// avatar can take: head turn, eyes, brows, mouth shapes, emotions, arm directions, wrist turns and finger bends.
// No DOM here (the tests drive it with made-up landmarks).
//
// Space: the avatar's world, as three.js and VRM have it: +X the avatar's left, +Y up, +Z toward the viewer (the avatar
// faces the camera). The webcam's picture is the person seen from the front, so its x (right) is the world's +X and
// its y (down) the world's -Y; MediaPipe's depth z (smaller is nearer) is the world's -Z. Taken as it is, the avatar
// copies the person (their right hand moves its right hand, on the screen's left); "mirror" flips the picture first,
// so it moves like a reflection, as VTubers usually have it.
import { Matrix4, Quaternion, Vector3, Euler } from "three";
import { AutoRange, Hold, OneEuro, OneEuroMap, clamp01, ease, euroParams, lerp } from "./filters";
import { EYE_L, EYE_R, eyeOf, lipsOf } from "./facepts";
import { AWAY_AFTER, GESTURE_EMO, GESTURE_HOLD, GESTURE_STAY, emotePose, gestureOf, type Away, type Emote, type Gesture } from "./acts";

export interface Lm {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

export interface FaceRaw {
  /** ARKit names (MediaPipe's categoryName), 0…1 */
  blend: Record<string, number>;
  /** the face's pose: 16 numbers, column-major (canonical face model to camera, centimetres) */
  matrix: number[] | null;
  /** 478 points, 0…1 of the picture */
  points: Lm[];
  /** the picture's width over its height (the points' x and y are fractions of each); 16:9 if not given */
  aspect?: number;
}

export interface HandRaw {
  /** the person's hand, as MediaPipe tells it ("Left" is their left) */
  label: "Left" | "Right";
  score: number;
  /** 21 points in metres around the hand's centre */
  world: Lm[];
  /** 21 points, 0…1 of the picture */
  image: Lm[];
}

export interface PoseRaw {
  /** 33 points in metres around the hips */
  world: Lm[];
  image: Lm[];
}

/** One look of the camera. */
export interface TrackFrame {
  /** seconds */
  t: number;
  face: FaceRaw | null;
  hands: HandRaw[];
  pose: PoseRaw | null;
}

export type Side = "L" | "R";

export interface ArmPose {
  /** world directions of the upper arm and the forearm (unit) */
  upper: Vector3;
  lower: Vector3;
  /**
   * where the wrist is from the middle of the shoulders, in arm reaches (shoulder to wrist, straight): a 3D avatar
   * reaches its hand there with its own bones (so two hands that touch, touch, whatever its arms' length); the
   * directions then only say which way the elbow goes
   */
  hand: Vector3;
}

export interface HandPose {
  /** the hand's turn in the world, from its rest (fingers along the arm's T-pose line, the palm down) */
  rot: Quaternion;
  /** bends of each finger's three joints (thumb, index, middle, ring, little), radians */
  curl: number[];
  /** each finger's lean from the middle finger's line (radians, + toward the thumb) */
  spread: number[];
  /** where it is in the picture (0…1, after mirroring) */
  at: [number, number];
}

/** The avatar's pose: what every kind of model takes. */
export interface RigState {
  /** the head's turn (from looking straight at the camera) */
  head: Quaternion;
  yaw: number;
  pitch: number;
  roll: number;
  /** the head's offset from where it was calibrated (metres, roughly): leaning */
  lean: Vector3;
  blinkL: number;
  blinkR: number;
  /** gaze: -1…1 (+ the avatar's left, + up) */
  lookX: number;
  lookY: number;
  browUp: number;
  browDown: number;
  mouth: { open: number; aa: number; ih: number; ou: number; ee: number; oh: number };
  emo: { happy: number; angry: number; sad: number; surprised: number; relaxed: number };
  /** the face's 52 ARKit values, smoothed (for "perfect sync" models) */
  arkit: Record<string, number>;
  arms: Record<Side, ArmPose>;
  /** how much of each arm and hand is tracked (0: the rest pose) */
  armW: Record<Side, number>;
  hands: Record<Side, HandPose>;
  handW: Record<Side, number>;
  /** the upper body's turn, its sideways tilt (+: the avatar's left shoulder up) and its lean toward the camera (radians) */
  body: { yaw: number; roll: number; pitch: number };
  /** how sure the face is (0: lost, the head goes back to rest) */
  faceW: number;
}

export interface SolveOpts {
  mirror: boolean;
  /** 0 quick … 1 calm */
  smooth: number;
  /** blink both eyes together unless they differ a lot */
  linkEyes: boolean;
  /** smiles and frowns move the face (happy, angry, sad, surprised) */
  emotions: boolean;
  /** with the face lost the head drifts a little and the eyes look about (not a frozen stare) */
  idle: boolean;
  /** hand gestures set an expression (✌️ joy, 👍 calm, 🤘 surprise) */
  gestures: boolean;
  /** what the avatar does with the face gone a while */
  away: Away;
  /** the fingers follow the camera (else they rest a little curled; gestures are still read) */
  fingers: boolean;
}

export const DEFAULT_SOLVE: SolveOpts = { mirror: true, smooth: 0.5, linkEyes: true, emotions: true, idle: true, gestures: true, away: "calm", fingers: true };

/** The expressions a streamer can hold on a key (VRM's preset names). */
export const EMOS = ["happy", "angry", "sad", "surprised", "relaxed"] as const;
export type Emo = (typeof EMOS)[number];

// ------------------------------------------------------------ small math

const v3 = (p: Lm) => new Vector3(p.x, -p.y, -p.z);
const smoothstep = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** The angle between two vectors (radians, 0…π). */
export const angleOf = (a: Vector3, b: Vector3) => a.angleTo(b) || 0;

/** A rotation from an orthonormal frame: `fwd` the main axis, `up` turned to be square to it. */
export function frameRot(fwd: Vector3, up: Vector3): Quaternion {
  const x = fwd.clone().normalize();
  const z = new Vector3().crossVectors(x, up).normalize();
  const y = new Vector3().crossVectors(z, x).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

/** The world turn taking a frame at rest (`fwd0`, `up0`) to one now (`fwd`, `up`). */
export function frameDelta(fwd0: Vector3, up0: Vector3, fwd: Vector3, up: Vector3): Quaternion {
  return frameRot(fwd, up).multiply(frameRot(fwd0, up0).invert());
}

// ------------------------------------------------------------ mirroring

const swapLR = (k: string) => (k.endsWith("Left") ? `${k.slice(0, -4)}Right` : k.endsWith("Right") ? `${k.slice(0, -5)}Left` : k);
const flipLm = (p: Lm): Lm => ({ ...p, x: 1 - p.x });
const flipW = (p: Lm): Lm => ({ ...p, x: -p.x });
/** MediaPipe's pose landmarks, left and right swapped (index pairs 1–4, 2–5, 3–6, 7–8, 9–10, 11–12, …). */
const POSE_SWAP = (() => {
  const m = Array.from({ length: 33 }, (_, i) => i);
  const pairs = [
    [1, 4],
    [2, 5],
    [3, 6],
    [7, 8],
    [9, 10],
    [11, 12],
    [13, 14],
    [15, 16],
    [17, 18],
    [19, 20],
    [21, 22],
    [23, 24],
    [25, 26],
    [27, 28],
    [29, 30],
    [31, 32],
  ];
  for (const [a, b] of pairs) {
    m[a] = b;
    m[b] = a;
  }
  return m;
})();

/** A frame as if the picture were flipped left to right. */
export function mirrorFrame(f: TrackFrame): TrackFrame {
  const face = f.face && {
    blend: Object.fromEntries(Object.entries(f.face.blend).map(([k, v]) => [swapLR(k), v])),
    // S·M·S with S = diag(-1, 1, 1, 1): the pose seen in a mirror
    matrix: f.face.matrix && f.face.matrix.map((v, i) => ((i % 4 === 0) !== (Math.floor(i / 4) === 0) ? -v : v)),
    points: f.face.points.map(flipLm),
    aspect: f.face.aspect,
  };
  return {
    t: f.t,
    face,
    hands: f.hands.map((h) => ({ ...h, label: h.label === "Left" ? "Right" : "Left", world: h.world.map(flipW), image: h.image.map(flipLm) })),
    pose: f.pose && { world: POSE_SWAP.map((i) => flipW(f.pose!.world[i])), image: POSE_SWAP.map((i) => flipLm(f.pose!.image[i])) },
  };
}

// ------------------------------------------------------------ the face

/** The face's turn and place from MediaPipe's matrix (null: none). */
export function headFromMatrix(m: number[] | null): { rot: Quaternion; pos: Vector3 } | null {
  if (!m || m.length !== 16 || !m.every(Number.isFinite)) return null;
  const pos = new Vector3(),
    rot = new Quaternion(),
    sc = new Vector3();
  new Matrix4().fromArray(m).decompose(pos, rot, sc);
  return { rot, pos };
}

/** Yaw (+ to the avatar's left), pitch (+ up) and roll (+ toward its left shoulder… seen from the front, clockwise). */
export function eulerOf(q: Quaternion): { yaw: number; pitch: number; roll: number } {
  const e = new Euler().setFromQuaternion(q, "YXZ");
  // turning +Z toward +X is +yaw; nodding the face up (+Z toward +Y) is a negative X turn
  return { yaw: e.y, pitch: -e.x, roll: e.z };
}

/** Mouth shapes (VRM's five vowels) from the face's mouth blendshapes. */
export function visemesOf(b: Record<string, number>, open: number) {
  const g = (k: string) => b[k] ?? 0;
  const pucker = g("mouthPucker"),
    funnel = g("mouthFunnel");
  const stretch = (g("mouthStretchLeft") + g("mouthStretchRight")) / 2;
  const smile = (g("mouthSmileLeft") + g("mouthSmileRight")) / 2;
  const round = clamp01(Math.max(pucker, funnel) * 1.4);
  const wide = clamp01(stretch * 2 + smile * 0.6);
  let ou = clamp01(pucker * 1.5) * (1 - open * 0.5);
  let oh = clamp01(funnel * 1.6) * clamp01(0.3 + open);
  let ee = wide * (1 - round) * clamp01(0.25 + open * 1.2);
  let ih = wide * (1 - round) * clamp01(open * 1.5) * 0.5;
  let aa = open * (1 - round * 0.8) * (1 - wide * 0.4);
  const sum = aa + ih + ou + ee + oh;
  // together they never open the mouth further than the jaw is open (nor shut it below it)
  const cap = Math.max(open, Math.min(1, Math.max(ou, oh)));
  if (sum > cap && sum > 0) {
    const k = cap / sum;
    aa *= k;
    ih *= k;
    ou *= k;
    ee *= k;
    oh *= k;
  }
  return { open, aa, ih, ou, ee, oh };
}

// ------------------------------------------------------------ hands

/** MediaPipe's hand points: wrist 0; thumb 1–4; index 5–8; middle 9–12; ring 13–16; little 17–20. */
const FINGERS = [
  [1, 2, 3, 4],
  [5, 6, 7, 8],
  [9, 10, 11, 12],
  [13, 14, 15, 16],
  [17, 18, 19, 20],
];

/** Each finger's three joint bends (15 numbers, radians) from the hand's 21 points (any space). */
export function fingerCurls(p: Vector3[]): number[] {
  const out: number[] = [];
  for (let f = 0; f < 5; f++) {
    const [a, b, c, d] = FINGERS[f].map((i) => p[i]);
    const s0 = a.clone().sub(p[0]),
      s1 = b.clone().sub(a),
      s2 = c.clone().sub(b),
      s3 = d.clone().sub(c);
    // the thumb's base bends from the palm's line even when straight: its first joint less so
    const base = f === 0 ? Math.max(0, angleOf(s0, s1) - 0.35) : angleOf(s0, s1);
    out.push(Math.min(1.7, base), Math.min(1.9, angleOf(s1, s2)), Math.min(1.6, angleOf(s2, s3)));
  }
  return out;
}

/** A finger's sideways lean is at most this (radians): wider is a tracking error, not a hand. */
const SPREAD_MAX = 0.45;

/**
 * How far each finger's first bone leans from the middle finger's line, in the palm (radians, + toward the thumb).
 * A curled finger's first bone points into the palm: what is left of it in the palm's plane is a few millimetres of
 * noise, and its angle would swing the bent finger out sideways (a fist's little finger standing up), so the lean
 * fades as the bone leaves the plane.
 */
export function fingerSpread(p: Vector3[], normal: Vector3, side: Side): number[] {
  const mid = p[9].clone().sub(p[0]).projectOnPlane(normal).normalize();
  // across the palm toward the index finger's side (for a left hand; the other way for a right one)
  const across = new Vector3().crossVectors(normal, mid).normalize();
  const s = side === "L" ? 1 : -1;
  return FINGERS.map(([a, b], f) => {
    if (f === 0) return 0;
    const bone = p[b].clone().sub(p[a]);
    const len = bone.length();
    if (len < 1e-9) return 0;
    const d = bone.projectOnPlane(normal);
    // the share of the bone in the palm's plane: 1 straight, cos of the bend when curled
    const flat = d.length() / len;
    const w = Math.min(1, Math.max(0, (flat - 0.5) / 0.35));
    const ang = Math.atan2(d.dot(across), d.dot(mid));
    return s * Math.max(-SPREAD_MAX, Math.min(SPREAD_MAX, ang)) * w * w * (3 - 2 * w);
  });
}

/** The palm's normal (the way it faces) for a hand of `side` from its points in the world. */
export function palmNormal(p: Vector3[], side: Side): Vector3 {
  const n = new Vector3().crossVectors(p[5].clone().sub(p[0]), p[17].clone().sub(p[0])).normalize();
  return side === "L" ? n.negate() : n;
}

/** A hand's rest frame in the T-pose: fingers out along ±X, the palm facing down. */
export const handRestFwd = (side: Side) => new Vector3(side === "L" ? 1 : -1, 0, 0);
export const PALM_DOWN = new Vector3(0, -1, 0);

/** The hand's pose from its world points (in the avatar's world). */
export function handPoseOf(world: Vector3[], side: Side, at: [number, number]): HandPose {
  const fwd = world[9].clone().sub(world[0]).normalize();
  const n = palmNormal(world, side);
  return { rot: frameDelta(handRestFwd(side), PALM_DOWN, fwd, n), curl: fingerCurls(world), spread: fingerSpread(world, n, side), at };
}

/**
 * Whether a tracked hand's wrist is where the body's wrist `w` is (in the picture): the hand vouches for it. A fist or a
 * hand turned edge-on makes MediaPipe's body model unsure of the wrist while the hand model still sees it plainly.
 */
export function handAtWrist(w: Lm | undefined, hands: HandRaw[], aspect = 16 / 9): boolean {
  if (!w) return false;
  return hands.some((h) => h.image[0] && Math.hypot((h.image[0].x - w.x) * aspect, h.image[0].y - w.y) < 0.12);
}

/** A hand's bounds in the picture. */
export function handBox(h: HandRaw): [number, number, number, number] {
  let x0 = 1,
    y0 = 1,
    x1 = 0,
    y1 = 0;
  for (const q of h.image) {
    x0 = Math.min(x0, q.x);
    y0 = Math.min(y0, q.y);
    x1 = Math.max(x1, q.x);
    y1 = Math.max(y1, q.y);
  }
  return [x0, y0, x1, y1];
}

/**
 * The hands, each once: MediaPipe sometimes finds one hand twice (as a left and a right, most of their bounds the
 * same), and both of the avatar's arms then go for it. Of two that overlap most of the smaller's area and whose points
 * lie on each other, the surer stays. Two hands held together (fingers touching, a heart) overlap as much, but their
 * points do not: both stay.
 */
export function oneEach(hands: HandRaw[]): HandRaw[] {
  if (hands.length < 2) return hands;
  const out: HandRaw[] = [];
  for (const h of [...hands].sort((a, b) => b.score - a.score)) {
    const [ax0, ay0, ax1, ay1] = handBox(h);
    const same = out.some((o) => {
      const [bx0, by0, bx1, by1] = handBox(o);
      const iw = Math.min(ax1, bx1) - Math.max(ax0, bx0),
        ih = Math.min(ay1, by1) - Math.max(ay0, by0);
      if (iw <= 0 || ih <= 0) return false;
      const small = Math.min((ax1 - ax0) * (ay1 - ay0), (bx1 - bx0) * (by1 - by0));
      if (!(small > 0 && (iw * ih) / small > 0.6)) return false;
      // the same hand: its points (wrist, knuckles, tips) on the other's, within a quarter of its size on average
      const n = Math.min(h.image.length, o.image.length);
      let d = 0;
      for (let i = 0; i < n; i++) d += Math.hypot(h.image[i].x - o.image[i].x, h.image[i].y - o.image[i].y);
      return n > 0 && d / n < 0.25 * Math.max(ax1 - ax0, ay1 - ay0, bx1 - bx0, by1 - by0);
    });
    if (!same) out.push(h);
  }
  return out;
}

/** The most the head's place leans the avatar, each way (metres); and how many seconds a held lean takes to fade. */
const LEAN_MAX = 0.2;
const LEAN_SETTLE = 30;
/** From the hips to the head, sitting (metres): the head's move over it is the body's tilt. */
const TORSO = 0.55;

// ------------------------------------------------------------ is the body a body?

export interface BodyCheck {
  /** the shoulders are a person's (their roll and turn may be used) */
  body: boolean;
  /** each arm's shoulder, elbow and wrist are believable */
  arm: Record<Side, boolean>;
}

/**
 * Whether MediaPipe's body points are a body. With the body out of the picture (sitting close, only the head and a
 * raised hand in view) it still guesses one, and puts its shoulders and elbows on the hand: the avatar's arms and
 * body then jump about. A body passes when its shoulders are inside the picture, below the face, about as wide as a
 * body is for that face and roughly under it, and on no hand; an arm when its parts are inside the picture, its two
 * bones of a believable length for those shoulders, and its elbow on no hand. `aspect`: the picture's width over height.
 */
export function bodyCheck(P: PoseRaw, face: Lm[] | null, hands: HandRaw[], aspect = 16 / 9): BodyCheck {
  const no: BodyCheck = { body: false, arm: { L: false, R: false } };
  const im = P.image;
  // (shoulders may sit a little under the picture's edge: MediaPipe still places them well from the neck and arms)
  const inside = (p: Lm | undefined, v: number, below = 1.01) => !!p && (p.visibility ?? 1) >= v && p.x > -0.01 && p.x < 1.01 && p.y > -0.01 && p.y < below;
  const d = (a: Lm, b: Lm) => Math.hypot((a.x - b.x) * aspect, a.y - b.y);
  // each hand's bounds, a little bigger
  const boxes = hands.map((h) => {
    const [x0, y0, x1, y1] = handBox(h);
    const mx = (x1 - x0) * 0.15,
      my = (y1 - y0) * 0.15;
    return [x0 - mx, y0 - my, x1 + mx, y1 + my];
  });
  const onHand = (p: Lm) => boxes.some(([x0, y0, x1, y1]) => p.x > x0 && p.x < x1 && p.y > y0 && p.y < y1);
  const ls = im[11],
    rs = im[12];
  if (!inside(ls, 0.5, 1.1) || !inside(rs, 0.5, 1.1) || onHand(ls) || onHand(rs)) return no;
  const sw = d(ls, rs);
  const mid = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2, z: 0 };
  if (onHand(mid)) return no;
  if (face && face.length >= 10) {
    let x0 = 1,
      x1 = 0,
      y0 = 1,
      y1 = 0;
    for (const q of face) {
      x0 = Math.min(x0, q.x);
      x1 = Math.max(x1, q.x);
      y0 = Math.min(y0, q.y);
      y1 = Math.max(y1, q.y);
    }
    const fw = (x1 - x0) * aspect,
      fh = y1 - y0;
    // shoulders 1.4–5 face widths apart, their middle below the chin's level and not far to the side of the face
    if (sw < fw * 1.4 || sw > fw * 5) return no;
    if (mid.y < y1 - fh * 0.1) return no;
    if (Math.abs(mid.x - (x0 + x1) / 2) * aspect > fw * 1.6) return no;
  } else if (sw < 0.1) return no;
  const arm = { L: false, R: false };
  for (const side of ["L", "R"] as Side[]) {
    const [si, ei, wi] = side === "L" ? [11, 13, 15] : [12, 14, 16];
    const S = im[si],
      E = im[ei],
      W = im[wi];
    if (!inside(E, 0.45) || !(inside(W, 0.35) || (inside(W, 0) && handAtWrist(W, hands, aspect))) || onHand(E)) continue;
    const up = d(S, E),
      lo = d(E, W);
    // seen from the front a bone looks shorter (toward the camera), never much longer than it is
    arm[side] = up > sw * 0.2 && up < sw * 1.4 && lo > sw * 0.15 && lo < sw * 1.4;
  }
  return { body: true, arm };
}

/** The shoulders' places in the picture, in picture heights across and down (x times the aspect): the body's when it is
 * believed, else guessed under the face (two and a half faces apart, half a face under the chin). `w`: their distance. */
export function shoulderPlaces(P: PoseRaw | null, face: Lm[] | null | undefined, aspect = 16 / 9): { L: [number, number]; R: [number, number]; w: number } | null {
  if (P) {
    const l = P.image[11],
      r = P.image[12];
    return { L: [l.x * aspect, l.y], R: [r.x * aspect, r.y], w: Math.hypot((l.x - r.x) * aspect, l.y - r.y) };
  }
  if (!face || face.length < 10) return null;
  let x0 = 1,
    x1 = 0,
    y0 = 1,
    y1 = 0;
  for (const p of face) {
    x0 = Math.min(x0, p.x);
    x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y);
    y1 = Math.max(y1, p.y);
  }
  const fw = (x1 - x0) * aspect,
    fh = y1 - y0,
    cx = ((x0 + x1) / 2) * aspect;
  if (fw <= 0 || fh <= 0) return null;
  const w = fw * 2.6,
    y = y1 + fh * 0.55;
  return { L: [cx + w / 2, y], R: [cx - w / 2, y], w };
}

/** A person's arm in shoulder widths: the upper arm, the forearm and the reach (shoulder to wrist, straight). */
export const ARM_UP = 0.85;
export const ARM_LO = 0.75;
export const ARM_REACH = ARM_UP + ARM_LO;

/** The wrist's place from the middle of the shoulders (in arm reaches) of an arm given by its two directions. */
export function handOf(upper: Vector3, lower: Vector3, side: Side): Vector3 {
  return new Vector3(side === "L" ? 0.5 : -0.5, 0, 0)
    .addScaledVector(upper, ARM_UP)
    .addScaledVector(lower, ARM_LO)
    .divideScalar(ARM_REACH);
}

/**
 * The arm from its shoulder to a wrist `t` (from the shoulder, in shoulder widths; x toward the avatar's left, y up, z
 * toward the camera): an upper arm 0.85 and a forearm 0.75. A wrist nearer than `minReach` of the arm's reach is taken
 * to be toward the camera; the elbow bends down and out, as an arm does.
 */
export function armToward(t0: Vector3, side: Side, minReach = 0.35): ArmPose {
  const s = side === "L" ? 1 : -1;
  const lu = ARM_UP,
    ll = ARM_LO,
    reach = ARM_REACH;
  const t = t0.clone();
  const near = reach * minReach;
  if (t.length() < near) t.z = Math.sqrt(Math.max(0, near * near - t.x * t.x - t.y * t.y));
  const D = t.length();
  const at = (v: Vector3) => handOf(new Vector3(), new Vector3(), side).add(v.clone().divideScalar(reach));
  if (D >= reach * 0.999 || D < 1e-6) {
    if (D < 1e-6) t.set(0, 0, 1);
    const dir = t.normalize();
    return { upper: dir.clone(), lower: dir.clone(), hand: at(dir.clone().multiplyScalar(reach)) };
  }
  const dir = t.clone().normalize();
  // the shoulder's angle off the line to the wrist (law of cosines)
  const a = Math.acos(Math.max(-1, Math.min(1, (lu * lu + D * D - ll * ll) / (2 * lu * D))));
  let pole = new Vector3(0.4 * s, -1, -0.1);
  pole.sub(dir.clone().multiplyScalar(pole.dot(dir)));
  if (pole.lengthSq() < 1e-6) pole = new Vector3(s, 0, 0).sub(dir.clone().multiplyScalar(s * dir.x));
  pole.normalize();
  const E = dir.clone().multiplyScalar(Math.cos(a) * lu).add(pole.multiplyScalar(Math.sin(a) * lu));
  const hand = dir.clone().multiplyScalar(D);
  return { upper: E.clone().normalize(), lower: hand.clone().sub(E).normalize(), hand: at(hand) };
}

/**
 * The arm from the shoulder to the hand seen in the picture (both in picture heights, down is +y), the hand taken to be
 * as far as the shoulder: nearer than the arm is long, it is toward the camera (a little over half the reach away).
 */
export function armTo(S: [number, number], W: [number, number], sw: number, side: Side): ArmPose {
  return armToward(new Vector3((W[0] - S[0]) / sw, -(W[1] - S[1]) / sw, 0), side, 0.55);
}

/** A webcam's focal length in picture heights (≈ 47° tall, 78° across the diagonal), and a person's shoulders (metres). */
const FOCAL = 1.15;
export const SHOULDERS_M = 0.37;

/**
 * Metres per picture height at the hand's distance: its palm's size (MediaPipe's world points are metres) over its size
 * in the picture. A palm turned away looks smaller, never bigger: of its four lines the two least shortened count. 0:
 * not known.
 */
export function handScale(hd: HandRaw, aspect = 16 / 9): number {
  const r = [
    [0, 5],
    [0, 17],
    [5, 17],
    [0, 9],
  ]
    .map(([a, b]) => {
      const wa = hd.world[a],
        wb = hd.world[b],
        ia = hd.image[a],
        ib = hd.image[b];
      if (!wa || !wb || !ia || !ib) return Infinity;
      const w = Math.hypot(wa.x - wb.x, wa.y - wb.y, wa.z - wb.z),
        i = Math.hypot((ia.x - ib.x) * aspect, ia.y - ib.y);
      return w > 1e-4 && i > 1e-4 ? w / i : Infinity;
    })
    .sort((a, b) => a - b);
  return Number.isFinite(r[1]) ? (r[0] + r[1]) / 2 : 0;
}

/**
 * Where the hand's wrist is from the middle of the shoulders (shoulder widths; x toward the avatar's left, y up, z toward
 * the camera), from its place in the picture and how big it looks there: a hand held toward the camera looks bigger,
 * and further from the picture's middle than it is (from a camera under the face, higher). `swM`: the shoulders'
 * width in metres. null: not known.
 */
export function handFromPicture(hd: HandRaw, sh: { L: [number, number]; R: [number, number]; w: number }, aspect = 16 / 9, swM = SHOULDERS_M): Vector3 | null {
  const kh = handScale(hd, aspect);
  if (!kh || !(sh.w > 1e-4)) return null;
  const ks = swM / sh.w;
  const cu = aspect / 2;
  const mu = (sh.L[0] + sh.R[0]) / 2,
    mv = (sh.L[1] + sh.R[1]) / 2;
  const u = hd.image[0].x * aspect,
    v = hd.image[0].y;
  const x = ((u - cu) * kh - (mu - cu) * ks) / swM,
    y = -((v - 0.5) * kh - (mv - 0.5) * ks) / swM,
    z = (FOCAL * (ks - kh)) / swM;
  return new Vector3(x, y, Math.max(-0.3, Math.min(1.5, z)));
}

/** With neither body nor face: the arm from where the hand is in the whole picture, roughly. */
export function armFromPicture(w: Lm, side: Side): ArmPose {
  const s = side === "L" ? 1 : -1;
  const x = (w.x - 0.5) * 2,
    y = (0.5 - w.y) * 2;
  const lift = clamp01((y + 1) / 1.6);
  const upper = new Vector3(s * (0.35 + Math.abs(x) * 0.4), lerp(-1, 0.1, lift), 0.45).normalize(),
    lower = new Vector3(x * 0.6 - s * 0.2, lerp(-0.2, 1, lift), 0.6).normalize();
  return { upper, lower, hand: handOf(upper, lower, side) };
}

// ------------------------------------------------------------ rest poses

/** Arms hanging at the sides, a little out and forward. */
export function restArm(side: Side): ArmPose {
  const s = side === "L" ? 1 : -1;
  const upper = new Vector3(0.28 * s, -1, 0.06).normalize(),
    lower = new Vector3(0.14 * s, -1, 0.22).normalize();
  return { upper, lower, hand: handOf(upper, lower, side) };
}
/** Hands hanging: fingers down, palms toward the legs, a little curled. */
export function restHand(side: Side): HandPose {
  const s = side === "L" ? 1 : -1;
  const rot = frameDelta(handRestFwd(side), PALM_DOWN, new Vector3(0.1 * s, -1, 0.15).normalize(), new Vector3(-s, 0, 0));
  return { rot, curl: [0.2, 0.15, 0.1, 0.25, 0.3, 0.2, 0.3, 0.35, 0.2, 0.35, 0.4, 0.2, 0.4, 0.45, 0.2], spread: [0, 0.05, 0, -0.05, -0.1], at: [side === "L" ? 0.8 : 0.2, 1.1] };
}

export function restState(): RigState {
  return {
    head: new Quaternion(),
    yaw: 0,
    pitch: 0,
    roll: 0,
    lean: new Vector3(),
    blinkL: 0,
    blinkR: 0,
    lookX: 0,
    lookY: 0,
    browUp: 0,
    browDown: 0,
    mouth: { open: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 },
    emo: { happy: 0, angry: 0, sad: 0, surprised: 0, relaxed: 0 },
    arkit: {},
    arms: { L: restArm("L"), R: restArm("R") },
    armW: { L: 0, R: 0 },
    hands: { L: restHand("L"), R: restHand("R") },
    handW: { L: 0, R: 0 },
    body: { yaw: 0, roll: 0, pitch: 0 },
    faceW: 0,
  };
}

// ------------------------------------------------------------ the solver

/**
 * Keeps the tracking's state between frames: smoothing, each person's ranges, the calibrated neutral, what to do
 * when a part is lost. `update` takes each new camera result (at the camera's rate); `tick` moves the avatar's pose
 * toward the latest one at the display's rate, so it stays fluid between camera frames.
 */
// ------------------------------------------------------------ calibration

/** What a guided calibration learnt: each value's range (rest → full) and the rests. */
export interface Calibration {
  ranges: Partial<Record<"blinkL" | "blinkR" | "openL" | "openR" | "jaw" | "lip" | "browUp" | "smile", [number, number]>>;
  gaze0?: [number, number];
  mouthW0?: number;
  neutral?: [number, number, number, number];
}

/** The calibration's steps, in order: each a couple of seconds of the face held one way. */
export const CALIB_STEPS = ["neutral", "eyesShut", "mouthOpen", "smile", "browsUp"] as const;
export type CalibStep = (typeof CALIB_STEPS)[number];

/** The `q` quantile (0…1) of some numbers (NaN for none). */
export function quantile(v: number[], q: number): number {
  const a = v.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const i = Math.min(a.length - 1, Math.max(0, (a.length - 1) * q));
  const lo = Math.floor(i);
  return a[lo] + (a[Math.min(a.length - 1, lo + 1)] - a[lo]) * (i - lo);
}

/**
 * The ranges from each step's samples (the Solver's raw values, see startSamples). A range is kept only where the
 * step really moved it (a step done wrong, or a face not seen, leaves that value to learn itself as before).
 */
export function calibFrom(steps: Partial<Record<CalibStep, Record<string, number[]>>>): Calibration {
  const c: Calibration = { ranges: {} };
  const rest = steps.neutral ?? {};
  const med = (s: Record<string, number[]> | undefined, k: string, q = 0.5) => quantile(s?.[k] ?? [], q);
  // rising values: rest's middle → the step's upper part
  const up = (key: keyof Calibration["ranges"], step: CalibStep, k: string, minGap: number) => {
    const lo = med(rest, k),
      hi = med(steps[step], k, 0.75);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi - lo >= minGap) c.ranges[key] = [lo, hi];
  };
  up("blinkL", "eyesShut", "blinkL", 0.12);
  up("blinkR", "eyesShut", "blinkR", 0.12);
  up("jaw", "mouthOpen", "jaw", 0.12);
  up("lip", "mouthOpen", "lip", 0.08);
  up("smile", "smile", "smile", 0.1);
  up("browUp", "browsUp", "browUp", 0.08);
  // the lids' gap falls when shut: shut's lower part → rest's middle
  for (const k of ["openL", "openR"] as const) {
    const hi = med(rest, k),
      lo = med(steps.eyesShut, k, 0.25);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi - lo >= 0.05) c.ranges[k] = [lo, hi];
  }
  const gx = med(rest, "gx"),
    gy = med(rest, "gy");
  if (Number.isFinite(gx) && Number.isFinite(gy)) c.gaze0 = [gx, gy];
  const mw = med(rest, "mw");
  if (Number.isFinite(mw) && mw > 0) c.mouthW0 = mw;
  return c;
}

/** Each person's learnt ranges, from scratch. */
function newRanges() {
  return {
    blinkL: new AutoRange(0.05, 0.6, 0.35),
    blinkR: new AutoRange(0.05, 0.6, 0.35),
    jaw: new AutoRange(0.02, 0.4, 0.3),
    browUp: new AutoRange(0.05, 0.5, 0.3),
    browDown: new AutoRange(0.02, 0.4, 0.3),
    smile: new AutoRange(0.02, 0.5, 0.35),
    /** from the points: each eye's lid gap (over its width), the lips' gap (over the eyes' distance) */
    openL: new AutoRange(0.1, 0.3, 0.12),
    openR: new AutoRange(0.1, 0.3, 0.12),
    lip: new AutoRange(0.01, 0.3, 0.22),
  };
}

export class Solver {
  opts: SolveOpts = { ...DEFAULT_SOLVE };
  /** the pose the avatar is moving toward, and the one it has */
  target = restState();
  state = restState();
  private blend = new OneEuroMap();
  private headF = [new OneEuro(), new OneEuro(), new OneEuro(), new OneEuro()];
  private leanF = [new OneEuro(), new OneEuro(), new OneEuro()];
  /** each arm's wrist place (3) and its two bones' directions (3 + 3), calmed */
  private armF: Record<Side, OneEuro[]> = { L: Array.from({ length: 9 }, () => new OneEuro()), R: Array.from({ length: 9 }, () => new OneEuro()) };
  private ranges = newRanges();
  private gaze0: [number, number] | null = null;
  private mouthW0 = 0;
  private calibrated = false;
  /** while calibrating: the raw values of each face seen */
  private samples: Record<string, number[]> | null = null;
  private neutral = new Quaternion();
  private neutralPos: Vector3 | null = null;
  private wantCalibrate = false;
  private faceHold = new Hold(0.4, 0.8);
  /** a lost arm or hand stays a moment (a blink of the tracking), then goes down to rest over most of a second */
  private armHold: Record<Side, Hold> = { L: new Hold(0.3, 0.8), R: new Hold(0.3, 0.8) };
  private handHold: Record<Side, Hold> = { L: new Hold(0.25, 0.8), R: new Hold(0.25, 0.8) };
  /** frames in a row the body has looked like one (it is taken only after a few: a guess flickers) */
  private bodyRun = 0;
  private armRun: Record<Side, number> = { L: 0, R: 0 };
  private armMiss: Record<Side, number> = { L: 0, R: 0 };
  private armTrust: Record<Side, boolean> = { L: false, R: false };
  /** each arm as the body last showed it */
  private bodyArm: Record<Side, ArmPose | null> = { L: null, R: null };
  /** the last frame's check (for the overlay and tests) */
  bodySeen: BodyCheck = { body: false, arm: { L: false, R: false } };
  private lastT = -1;
  private lastHead: Quaternion | null = null;
  /** blink when the face is lost (so it never stares) */
  private idleBlink = 0;
  private nextIdleBlink = 2;
  /** an expression held by a hotkey or a button, over the camera's (null: the camera's) */
  held: Emo | null = null;
  /** an expression for a while (a gesture, the chat): until `until` (the ticks' clock, s) */
  private flash: { emo: Emo; until: number } | null = null;
  /** the emote playing and when it began (the ticks' clock) */
  private emote: { e: Emote; t0: number } | null = null;
  /** each hand's gesture and since when it has been held */
  private gest: Record<Side, { g: Gesture | null; since: number }> = { L: { g: null, since: 0 }, R: { g: null, since: 0 } };
  /** the last tick's time; when a face was last seen (-1: never); how far into the away pose the avatar is */
  private nowT = 0;
  private faceAt = -1;
  awayW = 0;
  /** the idle drift last added to the head (taken off before the next step, so it never builds up) and the eyes'
   *  wandering look: where they go and when they move next */
  private drift = { yaw: 0, pitch: 0, roll: 0, q: new Quaternion() };
  private wander = { x: 0, y: 0, next: 1 };
  /** which of the camera's hands is which arm, last time (for when MediaPipe swaps its labels) */
  private handAt: Record<Side, [number, number] | null> = { L: null, R: null };

  setOpts(o: Partial<SolveOpts>) {
    Object.assign(this.opts, o);
    const p = euroParams(this.opts.smooth);
    this.blend.setParams(p.minCutoff * 2, p.beta);
    for (const f of [...this.headF, ...this.leanF, ...this.armF.L, ...this.armF.R]) {
      f.minCutoff = p.minCutoff;
      f.beta = p.beta;
    }
  }

  constructor(o: Partial<SolveOpts> = {}) {
    this.setOpts(o);
  }

  /** The next face seen becomes "looking straight ahead" (head turn and place). */
  calibrate() {
    this.wantCalibrate = true;
  }

  /** Starts collecting each face's raw values (for a calibration step); `takeSamples` ends it. */
  startSamples() {
    this.samples = {};
  }

  takeSamples(): Record<string, number[]> {
    const s = this.samples ?? {};
    this.samples = null;
    return s;
  }

  /** A calibration's result (see calibFrom): the ranges, the irises' rest and the mouth's width. */
  applyCalibration(c: Calibration) {
    for (const [k, r] of Object.entries(c.ranges)) {
      const ar = this.ranges[k as keyof typeof this.ranges];
      if (ar && r) ar.set(r[0], r[1]);
    }
    if (c.gaze0) this.gaze0 = [c.gaze0[0], c.gaze0[1]];
    if (c.mouthW0) this.mouthW0 = c.mouthW0;
    if (c.neutral) this.neutral.set(c.neutral[0], c.neutral[1], c.neutral[2], c.neutral[3]);
    this.calibrated = true;
  }

  /** Back to learning everything by itself (a new person; the calibration forgotten). */
  forgetCalibration() {
    this.ranges = newRanges();
    this.gaze0 = null;
    this.mouthW0 = 0;
    this.calibrated = false;
  }

  /** The head's "straight ahead" (for keeping it with a calibration). */
  neutralRot(): [number, number, number, number] {
    return [this.neutral.x, this.neutral.y, this.neutral.z, this.neutral.w];
  }

  /** Forgets each person's learnt ranges and the neutral (a new person, or the camera moved). */
  reset() {
    this.blend.reset();
    for (const f of [...this.headF, ...this.leanF, ...this.armF.L, ...this.armF.R]) f.reset();
    this.neutral.identity();
    this.neutralPos = null;
    this.lastT = -1;
    this.lastHead = null;
    this.target = restState();
  }

  /** A new camera result (`now`: seconds, for losing parts). */
  update(raw: TrackFrame, now = raw.t) {
    const f = this.opts.mirror ? mirrorFrame(raw) : raw;
    const dt = this.lastT < 0 ? 1 / 30 : Math.min(0.25, Math.max(1e-3, f.t - this.lastT));
    this.lastT = f.t;
    const T = this.target;
    // ---- the face
    const head = f.face ? headFromMatrix(f.face.matrix) : null;
    const fw = this.faceHold.weight(!!head, now);
    T.faceW = fw;
    if (f.face && head) {
      this.faceAt = now;
      if (this.wantCalibrate || !this.neutralPos) {
        // the first face (or a calibration): straight ahead is the camera's line, the place is where it is now
        if (this.wantCalibrate) this.neutral.copy(head.rot);
        this.neutralPos = head.pos.clone();
        this.wantCalibrate = false;
      }
      // the turn from neutral, the short way round, then smoothed as a quaternion's parts (renormalised)
      const q = head.rot.clone().multiply(this.neutral.clone().invert());
      if (this.lastHead && this.lastHead.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
      const hq = new Quaternion(this.headF[0].next(q.x, dt), this.headF[1].next(q.y, dt), this.headF[2].next(q.z, dt), this.headF[3].next(q.w, dt)).normalize();
      this.lastHead = hq.clone();
      T.head.copy(hq);
      const e = eulerOf(hq);
      T.yaw = e.yaw;
      T.pitch = e.pitch;
      T.roll = e.roll;
      // centimetres to metres, within reason
      const lim = (v: number) => Math.max(-LEAN_MAX, Math.min(LEAN_MAX, v));
      const d = head.pos.clone().sub(this.neutralPos).multiplyScalar(0.01);
      d.set(lim(d.x), lim(d.y), lim(d.z));
      // a lean is a move, not a new seat: where the head stays becomes its rest, slowly (someone who moved over in
      // their chair is not shown leaning for the rest of the stream)
      this.neutralPos.lerp(head.pos, 1 - Math.exp(-dt / LEAN_SETTLE));
      T.lean.set(this.leanF[0].next(d.x, dt), this.leanF[1].next(d.y, dt), this.leanF[2].next(d.z, dt));
      this.face(f.face, dt);
    } else if (fw < 1) {
      const k = 1 - fw;
      T.head.slerp(new Quaternion(), k);
      T.yaw *= fw;
      T.pitch *= fw;
      T.roll *= fw;
      T.lean.multiplyScalar(fw);
      T.mouth.open *= fw;
      for (const m of ["aa", "ih", "ou", "ee", "oh"] as const) T.mouth[m] *= fw;
      for (const m of Object.keys(T.emo) as (keyof RigState["emo"])[]) T.emo[m] *= fw;
      T.lookX *= fw;
      T.lookY *= fw;
      T.browUp *= fw;
      T.browDown *= fw;
    }
    // ---- arms, from the body's points (only a believable body, a few frames in a row: not one made of a hand)
    const aspect = f.face?.aspect && f.face.aspect > 0 ? f.face.aspect : 16 / 9;
    const chk = f.pose ? bodyCheck(f.pose, f.face?.points ?? null, f.hands, aspect) : null;
    this.bodySeen = chk ?? { body: false, arm: { L: false, R: false } };
    this.bodyRun = chk?.body ? this.bodyRun + 1 : 0;
    const P = this.bodyRun >= 3 ? f.pose : null;
    const shoulders = P ? [P.world[11], P.world[12]] : null;
    const sh = shoulderPlaces(P, f.face?.points, aspect);
    const seen = this.sides(f.hands, P, sh, aspect);
    for (const side of ["L", "R"] as Side[]) {
      const [s, e, w] = side === "L" ? [11, 13, 15] : [12, 14, 16];
      const wristOk = !!P && ((P.world[w]?.visibility ?? 0) > 0.35 || handAtWrist(P.image[w], f.hands, aspect));
      let pass = !!chk?.body && chk.arm[side] && !!P && (P.world[e]?.visibility ?? 0) > 0.45 && wristOk;
      // the body's wrist far from the hand seen on this side: the body is wrong there (its guess of a wrist out of
      // view, or on the shoulder); the hand has its own model and is believed
      const hd = seen[side];
      if (pass && P && hd && hd.score > 0.4) {
        const off = Math.hypot((hd.image[0].x - P.image[w].x) * aspect, hd.image[0].y - P.image[w].y);
        if (off > Math.max(0.2, (sh?.w ?? 0) * 0.5)) pass = false;
      }
      // trusted after 3 good frames in a row, lost after 3 bad ones (one doubtful frame does not drop the arm)
      if (pass) {
        this.armRun[side]++;
        this.armMiss[side] = 0;
        if (this.armRun[side] >= 3) this.armTrust[side] = true;
      } else {
        this.armRun[side] = 0;
        if (++this.armMiss[side] >= 3) this.armTrust[side] = false;
      }
      const ok = pass && this.armTrust[side];
      const aw = this.armHold[side].weight(this.armTrust[side], now);
      T.armW[side] = aw;
      if (ok && P) {
        const S = v3(P.world[s]),
          E = v3(P.world[e]),
          W = v3(P.world[w]);
        const up = E.clone().sub(S),
          lo = W.clone().sub(E);
        // depth is the camera's weakest guess: never far behind the body
        up.z = Math.max(up.z, -0.35 * up.length());
        lo.z = Math.max(lo.z, -0.5 * lo.length());
        // the wrist from the shoulders' middle, in the person's shoulder widths, then arm reaches
        const sl = v3(P.world[11]),
          sr = v3(P.world[12]);
        const swW = Math.max(1e-3, sl.distanceTo(sr));
        const rel = W.clone().sub(S).divideScalar(swW);
        rel.z = Math.max(rel.z, -0.3);
        // the elbow only as far as it is sure: at the picture's edge (or past it) MediaPipe guesses it, a few
        // centimetres elsewhere each frame, and the arm swung about it; there the arm bends as an arm does
        const ei = P.image[e];
        const ew =
          smoothstep(0.5, 0.85, ei.visibility ?? 0) * smoothstep(1, 0.92, ei.y) * smoothstep(0, 0.06, ei.x) * smoothstep(1, 0.94, ei.x);
        const bent = armToward(rel, side);
        up.normalize();
        lo.normalize();
        const upper = bent.upper.clone().lerp(up, ew).normalize(),
          lower = bent.lower.clone().lerp(lo, ew).normalize();
        const hand = rel.add(new Vector3(side === "L" ? 0.5 : -0.5, 0, 0)).divideScalar(ARM_REACH);
        T.arms[side] = { upper, lower, hand };
        this.bodyArm[side] = { upper: T.arms[side].upper.clone(), lower: T.arms[side].lower.clone(), hand: hand.clone() };
      }
    }
    // the body's tilt: sideways the shoulders' line when it is seen (it does not drift: a tilt held stays), else the
    // head's move to the side over the hips; toward the camera the head's move (the hips are rarely in the picture)
    const leanRoll = -Math.atan2(T.lean.x, TORSO);
    T.body.pitch = Math.atan2(T.lean.z, TORSO);
    if (shoulders && (shoulders[0].visibility ?? 0) > 0.5 && (shoulders[1].visibility ?? 0) > 0.5) {
      const a = v3(shoulders[0]),
        b = v3(shoulders[1]);
      const d = a.sub(b);
      T.body.roll = Math.atan2(d.y, d.x) * 0.9;
      T.body.yaw = -Math.atan2(d.z, d.x) * 0.5;
    } else {
      T.body.roll = leanRoll;
      T.body.yaw *= 0.9;
    }
    for (const side of ["L", "R"] as Side[]) {
      const hd = seen[side];
      const hw = this.handHold[side].weight(!!hd && hd.score > 0.4, now);
      T.handW[side] = hw;
      if (hd && hd.score > 0.4) {
        const world = hd.world.map(v3);
        T.hands[side] = handPoseOf(world, side, [hd.image[0].x, hd.image[0].y]);
        this.gesture(side, this.opts.gestures ? gestureOf(T.hands[side].curl, world) : null, now);
        if (!this.opts.fingers) {
          const r = restHand(side);
          T.hands[side].curl = r.curl;
          T.hands[side].spread = r.spread;
        }
        this.handAt[side] = [hd.image[0].x, hd.image[0].y];
        // a hand seen without the body's arm: the arm reaches from the shoulder (the body's, else guessed under the
        // face) to the hand; while the body's arm fades it is blended in by its weight (no jump from one to the other)
        const aw = T.armW[side];
        if (aw < 1) {
          const est = this.armSeen(hd, side, sh, P, aspect);
          const b = this.bodyArm[side];
          if (b && aw > 0) {
            est.upper.lerp(b.upper, aw).normalize();
            est.lower.lerp(b.lower, aw).normalize();
            est.hand.lerp(b.hand, aw);
          }
          T.arms[side] = est;
          T.armW[side] = Math.max(aw, hw);
        }
      } else {
        this.handAt[side] = null;
        this.gesture(side, null, now);
        // the hand just lost: its arm stays where it was and fades with the hand (it lowers, it does not drop)
        if (hw > T.armW[side]) T.armW[side] = hw;
      }
    }
    // both hands seen: how they stand to each other is the picture's (the surest thing it shows), whatever placed each
    // arm; two hands that touch on the camera touch on the avatar
    const hl = seen.L,
      hr = seen.R;
    if (hl && hr && hl.score > 0.4 && hr.score > 0.4) {
      const kl = handScale(hl, aspect),
        kr = handScale(hr, aspect);
      if (kl && kr) {
        const k = (kl + kr) / 2;
        const swM = P ? Math.max(0.1, v3(P.world[11]).distanceTo(v3(P.world[12]))) : SHOULDERS_M;
        const dx = ((hl.image[0].x - hr.image[0].x) * aspect * k) / swM / ARM_REACH,
          dy = (-(hl.image[0].y - hr.image[0].y) * k) / swM / ARM_REACH;
        const a = T.arms.L.hand,
          b = T.arms.R.hand;
        const mx = (a.x + b.x) / 2,
          my = (a.y + b.y) / 2;
        a.x = mx + dx / 2;
        a.y = my + dy / 2;
        b.x = mx - dx / 2;
        b.y = my - dy / 2;
      }
    }
    // calm: each arm's wrist and bones through One Euro, as the head (the body's points are MediaPipe's own, unfiltered:
    // they jitter by centimetres, and the avatar's arms shook as if fencing); from the start again when the arm is lost
    for (const side of ["L", "R"] as Side[]) {
      const a = T.arms[side],
        F = this.armF[side];
      if (!(T.armW[side] > 0)) {
        for (const g of F) g.reset();
        continue;
      }
      const c = [a.hand, a.upper, a.lower].map((v, i) => new Vector3(F[i * 3].next(v.x, dt), F[i * 3 + 1].next(v.y, dt), F[i * 3 + 2].next(v.z, dt)));
      const dir = (v: Vector3, raw: Vector3) => (v.lengthSq() > 1e-6 ? v.normalize() : raw.clone());
      T.arms[side] = { hand: c[0], upper: dir(c[1], a.upper), lower: dir(c[2], a.lower) };
    }
  }

  /** A hand's gesture this frame: held long enough, its expression for a while (renewed while it is held). */
  private gesture(side: Side, g: Gesture | null, now: number) {
    const G = this.gest[side];
    if (g !== G.g) {
      G.g = g;
      G.since = now;
    }
    if (g && now - G.since >= GESTURE_HOLD) this.flashEmo(GESTURE_EMO[g], GESTURE_STAY);
  }

  /** An expression for `seconds` (a gesture, the chat), under one held by a key. */
  flashEmo(emo: Emo, seconds: number) {
    this.flash = { emo, until: this.nowT + seconds };
  }

  /** Plays an emote (a wave, a bow…) over the tracked pose; another one already playing gives way. */
  play(e: Emote) {
    this.emote = { e, t0: this.nowT };
  }

  /** The emote playing (for the panel), or null. */
  get playing(): Emote | null {
    return this.emote && emotePose(this.emote.e, this.nowT - this.emote.t0).w > 0 ? this.emote.e : null;
  }

  /** An arm with no body's arm to go by: from the shoulder (the body's, else under the face) to the hand, as far from
   * the camera as the hand's size in the picture says; with neither, roughly from where the hand is in the picture. */
  private armSeen(hd: HandRaw, side: Side, sh: ReturnType<typeof shoulderPlaces>, P: PoseRaw | null, aspect: number): ArmPose {
    if (!sh) return armFromPicture(hd.image[0], side);
    const swM = P ? Math.max(0.1, v3(P.world[11]).distanceTo(v3(P.world[12]))) : SHOULDERS_M;
    const mid = handFromPicture(hd, sh, aspect, swM);
    if (!mid) return armTo(sh[side], [hd.image[0].x * aspect, hd.image[0].y], sh.w, side);
    return armToward(mid.sub(new Vector3(side === "L" ? 0.5 : -0.5, 0, 0)), side);
  }

  /** Which of the camera's hands is which arm: the body's wrists decide; else the side of the body the hand is on (a
   * hand well to one side is that side's: MediaPipe's left/right label is often the wrong way round, and an arm given
   * the other side's hand reaches across the chest); near the middle MediaPipe's label, kept steady by where they were. */
  private sides(hands: HandRaw[], P: PoseRaw | null, sh: ReturnType<typeof shoulderPlaces> = null, aspect = 16 / 9): Partial<Record<Side, HandRaw>> {
    const seen: Partial<Record<Side, HandRaw>> = {};
    for (const hd of oneEach(hands)) {
      let side: Side = hd.label === "Left" ? "L" : "R";
      const wi = hd.image[0];
      const dl = P ? Math.hypot(P.image[15].x - wi.x, P.image[15].y - wi.y) : 9,
        dr = P ? Math.hypot(P.image[16].x - wi.x, P.image[16].y - wi.y) : 9;
      const off = sh ? wi.x * aspect - (sh.L[0] + sh.R[0]) / 2 : 0;
      if (Math.min(dl, dr) < 0.15) {
        side = dl < dr ? "L" : "R";
      } else if (sh && Math.abs(off) > sh.w * 0.3) {
        side = off > 0 === sh.L[0] > sh.R[0] ? "L" : "R";
      } else if (!P) {
        const near = (s: Side) => (this.handAt[s] ? Math.hypot(this.handAt[s]![0] - wi.x, this.handAt[s]![1] - wi.y) : 9);
        const other: Side = side === "L" ? "R" : "L";
        if (near(other) < 0.06 && near(side) > 0.2) side = other;
      }
      if (seen[side]) {
        // two hands claimed one side: the other gets the less sure one
        const o: Side = side === "L" ? "R" : "L";
        if (!seen[o]) {
          if (hd.score > seen[side]!.score) {
            seen[o] = seen[side];
            seen[side] = hd;
          } else seen[o] = hd;
        }
      } else seen[side] = hd;
    }
    return seen;
  }

  private face(face: FaceRaw, dt: number) {
    const T = this.target;
    const raw = face.blend;
    const b: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) if (k !== "_neutral") b[k] = clamp01(this.blend.next(k, v, dt));
    T.arkit = b;
    const g = (k: string) => b[k] ?? 0;
    // the points (when MediaPipe gave all of them): the lids, irises and lips measured directly
    const pts = face.points.length >= 468 ? face.points : null;
    const aspect = face.aspect && face.aspect > 0 ? face.aspect : 16 / 9;
    // "L" is the frame's left (after a mirror the person's right eye)
    const eL = pts && eyeOf(pts, this.opts.mirror ? EYE_R : EYE_L, aspect),
      eR = pts && eyeOf(pts, this.opts.mirror ? EYE_L : EYE_R, aspect);
    const lips = pts && lipsOf(pts, aspect);
    const pf = (k: string, v: number) => this.blend.next(`_p:${k}`, v, dt);
    // eyes: looking down closes the lids a little on its own; each eye within its own learnt range
    const down = (g("eyeLookDownLeft") + g("eyeLookDownRight")) / 2;
    const rawBL = g("eyeBlinkLeft") - down * 0.25,
      rawBR = g("eyeBlinkRight") - down * 0.25;
    let nl = this.ranges.blinkL.next(rawBL, dt),
      nr = this.ranges.blinkR.next(rawBR, dt);
    // the lids' own gap: it still shows a blink when the dark softens the blendshapes
    if (eL && eR) {
      const sl = 1 - this.ranges.openL.next(pf("openL", eL.open + down * 0.04), dt),
        sr = 1 - this.ranges.openR.next(pf("openR", eR.open + down * 0.04), dt);
      nl = nl * 0.6 + sl * 0.4;
      nr = nr * 0.6 + sr * 0.4;
    }
    let bl = smoothstep(0.12, 0.82, nl);
    let br = smoothstep(0.12, 0.82, nr);
    if (this.opts.linkEyes && Math.abs(bl - br) < 0.35) bl = br = Math.max(bl, br) * 0.7 + Math.min(bl, br) * 0.3;
    T.blinkL = bl;
    T.blinkR = br;
    const toLeft = (g("eyeLookOutLeft") + g("eyeLookInRight")) / 2,
      toRight = (g("eyeLookInLeft") + g("eyeLookOutRight")) / 2;
    let lookX = Math.max(-1, Math.min(1, (toLeft - toRight) * 1.8));
    let lookY = Math.max(-1, Math.min(1, ((g("eyeLookUpLeft") + g("eyeLookUpRight")) / 2 - down) * 1.8));
    // the irises: where they sit between the corners (from the screen's look, learnt or calibrated)
    let gx = NaN,
      gy = NaN;
    if (eL && eR && pts && pts.length >= 478) {
      gx = pf("gx", (eL.gx + eR.gx) / 2);
      gy = pf("gy", (eL.gy + eR.gy) / 2);
      if (!this.gaze0) this.gaze0 = [gx, gy];
      else if (!this.calibrated) {
        // people mostly look at their screen: its look is the slow average
        const k = Math.min(1, dt * 0.05);
        this.gaze0[0] += (gx - this.gaze0[0]) * k;
        this.gaze0[1] += (gy - this.gaze0[1]) * k;
      }
      const ix = Math.max(-1, Math.min(1, (gx - this.gaze0[0]) / 0.13)),
        iy = Math.max(-1, Math.min(1, -(gy - this.gaze0[1]) / 0.07));
      // half-shut eyes hide the iris: the blendshapes then count for more
      const w = 0.7 * smoothstep(0.25, 0.65, 1 - Math.max(bl, br));
      lookX = lerp(lookX, ix, w);
      lookY = lerp(lookY, iy, w);
    }
    T.lookX = lookX;
    T.lookY = lookY;
    const browUpRaw = (g("browInnerUp") + g("browOuterUpLeft") + g("browOuterUpRight")) / 3;
    T.browUp = this.ranges.browUp.next(browUpRaw, dt);
    T.browDown = this.ranges.browDown.next((g("browDownLeft") + g("browDownRight")) / 2, dt);
    // the mouth: the jaw blendshape is slow to show a small opening; the lips' gap shows it at once
    let jaw = this.ranges.jaw.next(g("jawOpen"), dt);
    let gap = NaN,
      mw = NaN;
    const mb = { ...b };
    if (lips) {
      gap = pf("gap", lips.gap);
      mw = pf("mw", lips.width);
      jaw = jaw * 0.4 + this.ranges.lip.next(gap, dt) * 0.6;
      // the mouth's width at rest (closed, not smiling), learnt slowly; wider is "ee", narrower "ou"
      const smileNow = (g("mouthSmileLeft") + g("mouthSmileRight")) / 2;
      if (!this.mouthW0) this.mouthW0 = mw;
      else if (!this.calibrated && gap < 0.08 && smileNow < 0.25) this.mouthW0 += (mw - this.mouthW0) * Math.min(1, dt * 0.1);
      const wide = mw / this.mouthW0 - 1;
      if (wide > 0) mb.mouthStretchLeft = mb.mouthStretchRight = Math.max(g("mouthStretchLeft"), clamp01(wide * 2.2) * 0.5);
      else mb.mouthPucker = Math.max(g("mouthPucker"), clamp01(-wide * 3.5));
    }
    const open = smoothstep(0.05, 0.95, jaw);
    T.mouth = visemesOf(mb, open);
    if (this.samples) {
      const put = (k: string, v: number) => Number.isFinite(v) && (this.samples![k] ??= []).push(v);
      put("blinkL", rawBL);
      put("blinkR", rawBR);
      if (eL && eR) {
        put("openL", eL.open);
        put("openR", eR.open);
      }
      put("gx", gx);
      put("gy", gy);
      put("jaw", g("jawOpen"));
      put("lip", gap);
      put("mw", mw);
      put("browUp", browUpRaw);
      put("smile", (g("mouthSmileLeft") + g("mouthSmileRight")) / 2);
    }
    const smile = this.ranges.smile.next((g("mouthSmileLeft") + g("mouthSmileRight")) / 2, dt);
    if (this.opts.emotions) {
      const frown = (g("mouthFrownLeft") + g("mouthFrownRight")) / 2;
      T.emo.happy = smoothstep(0.35, 0.9, smile) * 0.8;
      T.emo.angry = smoothstep(0.35, 0.9, T.browDown) * (1 - T.emo.happy) * 0.7;
      T.emo.sad = smoothstep(0.25, 0.7, frown + g("browInnerUp") * 0.5) * (1 - T.emo.happy) * 0.7;
      T.emo.surprised = smoothstep(0.5, 0.95, T.browUp) * smoothstep(0.1, 0.4, (g("eyeWideLeft") + g("eyeWideRight")) / 2 + open * 0.3) * 0.8;
      T.emo.relaxed = 0;
    } else T.emo = { happy: 0, angry: 0, sad: 0, surprised: 0, relaxed: 0 };
  }

  /** Moves the avatar's pose toward the latest target (`dt` seconds since the last tick, `now` the time). */
  tick(dt: number, now: number): RigState {
    const S = this.state,
      T = this.target;
    // lost for long (no camera results at all): everything eases to rest
    if (this.lastT >= 0 && now - this.lastT > 1.2) {
      this.update({ t: this.lastT, face: null, hands: [], pose: null }, now);
    }
    const k = ease(22, dt),
      kh = ease(16, dt);
    this.nowT = now;
    // the emote playing (gone once over)
    const ep = this.emote ? emotePose(this.emote.e, now - this.emote.t0) : null;
    if (this.emote && now - this.emote.t0 > 0.5 && !(ep!.w > 0)) this.emote = null;
    const ew = ep?.w ?? 0;
    // away: the face gone a while (the camera having run); eased in over a few seconds, out over one
    const gone = this.opts.away !== "off" && this.lastT >= 0 && now - Math.max(this.faceAt, 0) > AWAY_AFTER && T.faceW < 0.01;
    this.awayW = lerp(this.awayW, gone ? 1 : 0, ease(gone ? 0.8 : 3, dt));
    const sleep = this.opts.away === "sleep" ? this.awayW : 0;
    // last step's drift off, the step toward the tracked head, then this step's drift on
    const D = this.drift;
    S.head.multiply(D.q.clone().invert());
    S.yaw -= D.yaw;
    S.pitch -= D.pitch;
    S.roll -= D.roll;
    S.head.slerp(T.head, k);
    S.yaw = lerp(S.yaw, T.yaw, k);
    S.pitch = lerp(S.pitch, T.pitch, k);
    S.roll = lerp(S.roll, T.roll, k);
    S.lean.lerp(T.lean, k);
    S.faceW = lerp(S.faceW, T.faceW, k);
    // the face lost: a slow drift of a few degrees (sines of unrelated speeds never repeat in a way the eye catches)
    const lost = this.opts.idle ? clamp01(1 - S.faceW) : 0;
    D.yaw = lost * (Math.sin(now * 0.31) * 0.6 + Math.sin(now * 0.13 + 1.1) * 0.4) * 0.07 * (1 - sleep);
    D.pitch = lost * (Math.sin(now * 0.23 + 2) * 0.6 + Math.sin(now * 0.11 + 0.3) * 0.4) * 0.04 * (1 - sleep);
    D.roll = lost * Math.sin(now * 0.19 + 0.5) * 0.03;
    // asleep: the head drops forward and leans, rising a little with each slow breath
    D.pitch += sleep * (-0.32 + Math.sin(now * 0.9) * 0.025);
    D.roll += sleep * 0.14;
    // the emote's turn of the head
    if (ep) {
      D.yaw += ep.yaw * ew;
      D.pitch += ep.pitch * ew;
      D.roll += ep.roll * ew;
    }
    D.q.setFromEuler(new Euler(-D.pitch, D.yaw, D.roll, "YXZ"));
    S.head.multiply(D.q);
    S.yaw += D.yaw;
    S.pitch += D.pitch;
    S.roll += D.roll;
    // ...and the eyes glance about now and then (a quick move, a still look), back to the middle half the time
    const W = this.wander;
    W.next -= dt;
    if (W.next <= 0) {
      const centre = Math.random() < 0.5;
      W.x = centre ? 0 : (Math.random() * 2 - 1) * 0.4;
      W.y = centre ? 0 : (Math.random() * 2 - 1) * 0.2;
      W.next = 1.2 + Math.random() * 2.5;
    }
    // blinks snap shut quickly (a blink lasts a tenth of a second)
    const kb = ease(40, dt);
    // never-staring: blink on a timer while the face is lost
    this.nextIdleBlink -= dt;
    if (this.nextIdleBlink <= 0) {
      this.idleBlink = 0.18;
      this.nextIdleBlink = 2 + Math.random() * 4;
    }
    this.idleBlink = Math.max(0, this.idleBlink - dt);
    const idle = this.idleBlink > 0 ? (1 - T.faceW) * Math.sin((this.idleBlink / 0.18) * Math.PI) : 0;
    // asleep: the eyes shut (slowly, not a blink)
    const shut = sleep > 0.01 ? smoothstep(0.2, 0.9, sleep) : 0;
    S.blinkL = lerp(S.blinkL, Math.max(T.blinkL * T.faceW, idle, shut), shut > 0 ? ease(3, dt) : kb);
    S.blinkR = lerp(S.blinkR, Math.max(T.blinkR * T.faceW, idle, shut), shut > 0 ? ease(3, dt) : kb);
    S.lookX = lerp(S.lookX, T.lookX + W.x * lost * (1 - sleep), k);
    S.lookY = lerp(S.lookY, T.lookY + W.y * lost * (1 - sleep), k);
    S.browUp = lerp(S.browUp, T.browUp, k);
    S.browDown = lerp(S.browDown, T.browDown, k);
    const km = ease(30, dt);
    for (const m of ["open", "aa", "ih", "ou", "ee", "oh"] as const) S.mouth[m] = lerp(S.mouth[m], T.mouth[m], km);
    // a held expression wins over the camera's, fully, easing in and out (a third of a second)
    const ke = ease(8, dt);
    // under it one for a while (a gesture, the chat), then the camera's; away, a calm face over the camera's nothing
    const over = this.held ?? (this.flash && now < this.flash.until ? this.flash.emo : null);
    if (this.flash && now >= this.flash.until) this.flash = null;
    for (const m of EMOS) {
      const cam = m === "relaxed" ? Math.max(T.emo[m], this.awayW * 0.8) : T.emo[m] * (1 - this.awayW);
      S.emo[m] = lerp(S.emo[m], over ? (m === over ? 1 : 0) : cam, ke);
    }
    for (const [n, v] of Object.entries(T.arkit)) S.arkit[n] = lerp(S.arkit[n] ?? 0, v * T.faceW, km);
    S.body.yaw = lerp(S.body.yaw, T.body.yaw, k);
    S.body.roll = lerp(S.body.roll, T.body.roll, k);
    S.body.pitch = lerp(S.body.pitch, T.body.pitch + (ep?.bodyPitch ?? 0) * ew, k);
    for (const side of ["L", "R"] as Side[]) {
      const rest = restArm(side),
        restH = restHand(side);
      // the weights' fade eased at both ends: an arm lost starts down gently and settles gently
      const aw = smoothstep(0, 1, T.armW[side]),
        hw = smoothstep(0, 1, T.handW[side]);
      S.armW[side] = lerp(S.armW[side], aw, kh);
      S.handW[side] = lerp(S.handW[side], hw, kh);
      const up = rest.upper.clone().lerp(T.arms[side].upper, aw).normalize(),
        lo = rest.lower.clone().lerp(T.arms[side].lower, aw).normalize();
      const hand = rest.hand.clone().lerp(T.arms[side].hand, aw);
      // an emote's arm over the tracked one, by its weight
      const ea = ep?.arms[side];
      if (ea) {
        up.lerp(ea.upper, ew).normalize();
        lo.lerp(ea.lower, ew).normalize();
        hand.lerp(ea.hand, ew);
      }
      S.arms[side].upper.lerp(up, kh).normalize();
      S.arms[side].lower.lerp(lo, kh).normalize();
      S.arms[side].hand.lerp(hand, kh);
      const eh = ep?.hands[side];
      const hr = restH.rot.clone().slerp(T.hands[side].rot, hw);
      if (eh) hr.slerp(eh.rot, ew);
      S.hands[side].rot.slerp(hr, kh);
      const mix = (a: number, b: number, e: number | undefined) => (e === undefined ? lerp(a, b, hw) : lerp(lerp(a, b, hw), e, ew));
      for (let i = 0; i < 15; i++) S.hands[side].curl[i] = lerp(S.hands[side].curl[i], mix(restH.curl[i], T.hands[side].curl[i], eh?.curl[i]), kh);
      for (let i = 0; i < 5; i++) S.hands[side].spread[i] = lerp(S.hands[side].spread[i], mix(restH.spread[i], T.hands[side].spread[i], eh?.spread[i]), kh);
      S.hands[side].at = [lerp(S.hands[side].at[0], lerp(restH.at[0], T.hands[side].at[0], hw), kh), lerp(S.hands[side].at[1], lerp(restH.at[1], T.hands[side].at[1], hw), kh)];
    }
    return S;
  }
}
