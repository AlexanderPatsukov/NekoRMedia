// The avatar's acts beyond the tracking: hand gestures that set an expression (✌️ joy, 👍 calm, 🤘 surprise), short
// emotes played over the tracked pose (a wave, a bow, a heart of both hands, a nod, a shake of the head), and what the
// avatar does with the streamer away from the camera (calm, or asleep). No DOM: the solver plays them.
import { Vector3 } from "three";
import { PALM_DOWN, armToward, frameDelta, handRestFwd, type ArmPose, type Emo, type HandPose, type Side } from "./solve";

// ------------------------------------------------------------ gestures

export type Gesture = "peace" | "thumbsUp" | "rock";
export const GESTURES: Gesture[] = ["peace", "thumbsUp", "rock"];
/** each gesture's expression */
export const GESTURE_EMO: Record<Gesture, Emo> = { peace: "happy", thumbsUp: "relaxed", rock: "surprised" };
/** a gesture counts once held this long (s); its expression stays this long after it (s) */
export const GESTURE_HOLD = 0.35;
export const GESTURE_STAY = 3;

/**
 * A hand's gesture from its fingers' bends (`fingerCurls`: thumb, index, middle, ring, little × 3 joints) and its 21
 * points (metres, y up), or null. A finger is out when its joints bend little in all, folded when they bend a lot;
 * in between it is neither (a hand half open is no gesture).
 */
export function gestureOf(curl: number[], p: Vector3[]): Gesture | null {
  if (curl.length < 15 || p.length < 21) return null;
  const bend = (f: number) => curl[f * 3] + curl[f * 3 + 1] + curl[f * 3 + 2];
  const out = (f: number) => bend(f) < 1.0;
  const folded = (f: number) => bend(f) > 1.9;
  const [, i, m, r, l] = [0, 1, 2, 3, 4];
  if (out(i) && out(m) && folded(r) && folded(l)) return "peace";
  if (out(i) && out(l) && folded(m) && folded(r)) return "rock";
  // the thumb out and up, the four fingers in a fist
  const thumbOut = curl[1] + curl[2] < 0.8;
  const up = p[4].clone().sub(p[2]).normalize().y;
  if (thumbOut && up > 0.7 && p[4].y - p[5].y > 0.03 && folded(i) && folded(m) && folded(r) && folded(l)) return "thumbsUp";
  return null;
}

// ------------------------------------------------------------ emotes

export type Emote = "wave" | "bow" | "heart" | "nod" | "shake";
export const EMOTES: Emote[] = ["wave", "bow", "heart", "nod", "shake"];
/** how long each plays (s) */
export const EMOTE_LEN: Record<Emote, number> = { wave: 2.6, bow: 2.2, heart: 2.8, nod: 1.3, shake: 1.4 };

/** An emote's pose at one moment: its weight over the tracked pose (0…1), the arms and hands it moves, and what it
 *  adds to the head's turn (radians) and to the body's lean toward the camera. */
export interface EmotePose {
  w: number;
  arms: Partial<Record<Side, ArmPose>>;
  hands: Partial<Record<Side, HandPose>>;
  yaw: number;
  pitch: number;
  roll: number;
  bodyPitch: number;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A hand turned so its fingers point along `fwd` and its palm faces `palm`, the fingers bent by `bend` each joint. */
function handAt(side: Side, fwd: Vector3, palm: Vector3, bend: number, thumb = 0.15): HandPose {
  const curl = [0, 1, 2, 3, 4].flatMap((f) => (f === 0 ? [thumb, thumb, thumb] : [bend, bend, bend]));
  return { rot: frameDelta(handRestFwd(side), PALM_DOWN, fwd.clone().normalize(), palm.clone().normalize()), curl, spread: [0, 0.08, 0, -0.08, -0.15], at: [side === "L" ? 0.7 : 0.3, 0.5] };
}

/** The emote `e` at `t` seconds since it began (its weight 0 before and after). */
export function emotePose(e: Emote, t: number): EmotePose {
  const len = EMOTE_LEN[e];
  const w = t < 0 || t > len ? 0 : smooth(0, 0.35, t) * smooth(len, len - 0.45, t);
  const out: EmotePose = { w, arms: {}, hands: {}, yaw: 0, pitch: 0, roll: 0, bodyPitch: 0 };
  if (w <= 0) return out;
  if (e === "wave") {
    // the right hand up by the head, waving from the elbow; the head tips a little toward it
    const sway = Math.sin(t * Math.PI * 2 * 1.6) * smooth(0.3, 0.6, t);
    out.arms.R = armToward(new Vector3(-0.3 + sway * 0.2, 0.75, 0.25), "R");
    out.hands.R = handAt("R", new Vector3(-sway * 0.35, 1, 0.1), new Vector3(0, 0, 1), 0.08);
    out.roll = -0.06;
    out.yaw = -0.05;
  } else if (e === "bow") {
    // forward from the hips and the head down, held a moment
    const k = smooth(0, 0.7, t) * smooth(len - 0.1, len - 0.8, t);
    out.bodyPitch = 0.38 * k;
    out.pitch = -0.32 * k;
  } else if (e === "heart") {
    // both hands meeting in front of the chest, fingers curved over, thumbs down: a heart; the head tilts
    for (const side of ["L", "R"] as Side[]) {
      const s = side === "L" ? 1 : -1;
      out.arms[side] = armToward(new Vector3(-0.4 * s, -0.08, 0.9), side);
      out.hands[side] = handAt(side, new Vector3(-0.32 * s, 0.95, 0.1), new Vector3(0, 0, -1), 0.5, 0.1);
    }
    out.roll = 0.12 * smooth(0.2, 0.8, t);
  } else if (e === "nod") {
    out.pitch = -0.2 * Math.max(0, Math.sin(t * Math.PI * 2 * 1.6));
  } else if (e === "shake") {
    out.yaw = 0.24 * Math.sin(t * Math.PI * 2 * 1.5);
  }
  return out;
}

// ------------------------------------------------------------ away

/** What the avatar does once the face has been gone a while: nothing, a calm face, or asleep (eyes shut, head down). */
export type Away = "off" | "calm" | "sleep";
/** the face gone this long (s) counts as away */
export const AWAY_AFTER = 15;
