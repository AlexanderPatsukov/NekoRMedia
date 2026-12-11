// What the face's points say directly, beside MediaPipe's blendshapes: where each iris sits between the eye's corners
// (the gaze), how far the lids are apart (a blink, even in the dark where the blendshapes go soft), and the gap and
// width of the lips (the mouth). Measured against the eye's own width or the distance between the eyes, so the
// numbers do not change with how far the face is from the camera. No DOM here.
import type { Lm } from "./solve";

/** MediaPipe's face mesh: an eye's corners (a, b), lids (top, bottom) and iris centre (only with the 478 points). */
export interface EyeIdx {
  a: number;
  b: number;
  top: number;
  bot: number;
  iris: number;
}

/** The person's right eye (on the left of an unmirrored picture) and left eye. */
export const EYE_R: EyeIdx = { a: 33, b: 133, top: 159, bot: 145, iris: 468 };
export const EYE_L: EyeIdx = { a: 362, b: 263, top: 386, bot: 374, iris: 473 };

export interface EyeLook {
  /** the iris from the eye's middle, along the corners' line toward the picture's +x, in eye widths */
  gx: number;
  /** the iris below the corners' line (picture y is down), in eye widths */
  gy: number;
  /** the lids' gap over the eye's width (open about 0.25–0.35, shut about 0.05) */
  open: number;
}

/** A point in square units: `aspect` is the picture's width over its height (MediaPipe's z is in widths). */
const sq = (p: Lm, aspect: number) => [p.x * aspect, p.y, p.z * aspect] as const;

export function eyeOf(points: Lm[], e: EyeIdx, aspect: number): EyeLook | null {
  const A = points[e.a],
    B = points[e.b],
    T = points[e.top],
    D = points[e.bot];
  if (!A || !B || !T || !D) return null;
  const a = sq(A, aspect),
    b = sq(B, aspect);
  let dx = b[0] - a[0],
    dy = b[1] - a[1];
  const w = Math.hypot(dx, dy);
  if (!(w > 1e-5)) return null;
  // the corners' line, pointing toward +x whichever corner is which (so a mirrored picture reads the same way)
  if (dx < 0) {
    dx = -dx;
    dy = -dy;
  }
  const ux = dx / w,
    uy = dy / w;
  const t = sq(T, aspect),
    d = sq(D, aspect);
  const open = Math.hypot(d[0] - t[0], d[1] - t[1]) / w;
  const I = points[e.iris];
  if (!I) return { gx: 0, gy: 0, open };
  const i = sq(I, aspect);
  const mx = i[0] - (a[0] + b[0]) / 2,
    my = i[1] - (a[1] + b[1]) / 2;
  return { gx: (mx * ux + my * uy) / w, gy: (-mx * uy + my * ux) / w, open };
}

export interface Lips {
  /** the inner lips' gap over the distance between the outer eye corners (shut 0, wide open about 0.5) */
  gap: number;
  /** the mouth's corner-to-corner width over the same (about 0.75–0.9 at rest) */
  width: number;
}

export function lipsOf(points: Lm[], aspect: number): Lips | null {
  const up = points[13],
    lo = points[14],
    l = points[61],
    r = points[291],
    ea = points[33],
    eb = points[263];
  if (!up || !lo || !l || !r || !ea || !eb) return null;
  const dist = (p: Lm, q: Lm) => {
    const a = sq(p, aspect),
      b = sq(q, aspect);
    return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  };
  const ipd = dist(ea, eb);
  if (!(ipd > 1e-5)) return null;
  return { gap: dist(up, lo) / ipd, width: dist(l, r) / ipd };
}
