// 2D avatars from layers: a PSD (or a set of PNGs the size of one picture), each layer's part found by its name
// ("Eye L", "глаз левый закрыт", "mouth_A", "волосы сзади"…), moved by the tracking like a cut-out puppet: the head turns
// (its front parts slide further than its back ones, so it seems round), tilts and nods; the eyes blink and look; the
// brows lift; the mouth opens and takes vowel shapes; the hair and ears swing behind; the body breathes; the hands
// follow the camera's, and an arm (a sleeve) turns about its shoulder and stretches to keep reaching its hand. Free of any SDK; any drawing program that saves PSD or PNG makes one.
import type { RigState, Side } from "./solve";

export type Part = "body" | "neck" | "head" | "face" | "eye" | "eyeClosed" | "pupil" | "brow" | "mouth" | "hairFront" | "hairBack" | "ear" | "tail" | "arm" | "hand" | "blush" | "other";

export interface Role {
  part: Part;
  side: Side | null;
  /** mouth: "closed", "open", "aa", "ih", "ou", "ee", "oh" */
  variant: string | null;
}

const has = (s: string, re: RegExp) => re.test(s);

/** The side in a layer's name ("eye_L", "Left eye", "глаз левый", "Глаз Л"). */
export function sideOf(name: string): Side | null {
  const s = name.toLowerCase();
  if (/(^|[^a-zа-яё])(l|left|л|лев\S*)([^a-zа-яё]|$)/.test(s) || /left|лев/.test(s)) return "L";
  if (/(^|[^a-zа-яё])(r|right|п|прав\S*)([^a-zа-яё]|$)/.test(s) || /right|прав/.test(s)) return "R";
  return null;
}

const VOWELS: [RegExp, string][] = [
  [/(^|[^a-zа-яё])(aa|a|а)$/, "aa"],
  [/(^|[^a-zа-яё])(ih|i|и)$/, "ih"],
  [/(^|[^a-zа-яё])(ou|u|у)$/, "ou"],
  [/(^|[^a-zа-яё])(ee|e|э|е)$/, "ee"],
  [/(^|[^a-zа-яё])(oh|o|о)$/, "oh"],
];

/** What a layer is, from its name (English or Russian; groups' names joined in front: "Head/Eye L/white"). */
export function roleOf(fullName: string): Role | null {
  const s = fullName.toLowerCase().trim();
  // the last part of the path decides first, then the groups above it
  const parts = s.split("/").reverse();
  for (const p of parts) {
    const r = roleOfOne(p.trim(), s);
    if (r) return r;
  }
  return null;
}

function roleOfOne(s: string, whole: string): Role | null {
  const side = sideOf(s) ?? sideOf(whole);
  const R = (part: Part, variant: string | null = null, sd: Side | null = side): Role => ({ part, side: sd, variant });
  if (has(s, /brow|бров/)) return R("brow");
  if (has(s, /pupil|iris|зрач|радуж/)) return R("pupil");
  if (has(s, /eye|глаз|wink/)) {
    if (has(whole, /clos|закр|blink|морг|shut|wink/)) return R("eyeClosed");
    return R("eye");
  }
  if (has(s, /mouth|рот|губ|lips?([^a-z]|$)|mth/)) {
    const tail = s.replace(/[\s_.\-]+$/, "");
    for (const [re, v] of VOWELS) if (re.test(tail) && !/(mouth|рот)$/.test(tail)) return R("mouth", v, null);
    if (has(s, /open|откр/)) return R("mouth", "open", null);
    return R("mouth", "closed", null);
  }
  if (has(s, /blush|румян|щёк|щек|cheek/)) return R("blush");
  if (has(s, /tail|хвост/)) return R("tail", null, null);
  if (has(s, /hair|волос|чёлк|челк|bang|fringe|прическ|причёск/)) {
    if (has(whole, /back|behind|зад|сзади|rear/)) return R("hairBack", null, null);
    return R("hairFront", null, null);
  }
  if (has(s, /(^|[^a-zа-яё])ears?([^a-z]|$)|ear[_\s.-]?[lr]$|уш|ухо/)) return R("ear");
  if (has(s, /(^|[^a-z])(arm|sleeve|forearm)s?([^a-z]|$)|рукав|предплеч/)) return R("arm");
  if (has(s, /hand|кист|ладон|рук/)) return R("hand");
  if (has(s, /face|лиц|skin|кож/)) return R("face", null, null);
  if (has(s, /head|голов/)) return R("head", null, null);
  if (has(s, /neck|ше[яию]/)) return R("neck", null, null);
  if (has(s, /body|тел|torso|тулов|shirt|одежд|cloth|hoodie|кофт|плеч|shoulder/)) return R("body", null, null);
  return null;
}

/** How far forward a part sits (the head's turn slides it by this much of the turn): makes the head seem round. */
const DEPTH: Record<Part, number> = {
  hairBack: -0.35,
  ear: -0.15,
  head: 0,
  face: 0.15,
  blush: 0.4,
  eye: 0.45,
  eyeClosed: 0.45,
  pupil: 0.5,
  brow: 0.5,
  mouth: 0.45,
  hairFront: 0.35,
  other: 0.3,
  body: 0,
  neck: 0,
  tail: 0,
  arm: 0,
  hand: 0,
};

const ON_HEAD = new Set<Part>(["head", "face", "eye", "eyeClosed", "pupil", "brow", "mouth", "hairFront", "hairBack", "ear", "blush"]);

export interface PuppetLayer {
  name: string;
  role: Role;
  img: HTMLCanvasElement;
  /** where it sits in the picture (its top-left) */
  x: number;
  y: number;
  /** its pixels' bounds (where it is not transparent), in the picture */
  box: { x: number; y: number; w: number; h: number };
  /** an unnamed layer sitting on the head moves with it */
  onHead: boolean;
  visible: boolean;
}

export interface Puppet {
  name: string;
  width: number;
  height: number;
  layers: PuppetLayer[];
  /** the neck: what the head turns about */
  pivot: { x: number; y: number };
  /** the head's bounds */
  head: { x: number; y: number; w: number; h: number };
}

function boundsOf(c: HTMLCanvasElement): { x: number; y: number; w: number; h: number } {
  const w = c.width,
    hh = c.height;
  if (!w || !hh) return { x: 0, y: 0, w: 0, h: 0 };
  const d = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  let x0 = w,
    y0 = hh,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < hh; y++)
    for (let x = 0; x < w; x++)
      if (d[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export interface RawLayer {
  name: string;
  img: HTMLCanvasElement;
  x: number;
  y: number;
  visible: boolean;
}

/** A puppet from layers (bottom first). */
export function puppetOf(name: string, width: number, height: number, raw: RawLayer[]): Puppet {
  const layers: PuppetLayer[] = [];
  for (const r of raw) {
    const role = roleOf(r.name);
    // a hidden layer with no part is an unused sketch; a hidden one with a part is a variant (a closed eye…)
    if (!role && !r.visible) continue;
    const b = boundsOf(r.img);
    if (!b.w) continue;
    layers.push({ name: r.name, role: role ?? { part: "other", side: null, variant: null }, img: r.img, x: r.x, y: r.y, box: { x: b.x + r.x, y: b.y + r.y, w: b.w, h: b.h }, onHead: false, visible: r.visible });
  }
  // the head's bounds: its own layer, else the face and eyes together, else the top third
  const headish = layers.filter((l) => l.role.part === "head" || l.role.part === "face");
  const src = headish.length ? headish : layers.filter((l) => l.role.part === "eye" || l.role.part === "mouth");
  let head = { x: width * 0.25, y: 0, w: width * 0.5, h: height * 0.45 };
  if (src.length) {
    const x0 = Math.min(...src.map((l) => l.box.x)),
      y0 = Math.min(...src.map((l) => l.box.y));
    const x1 = Math.max(...src.map((l) => l.box.x + l.box.w)),
      y1 = Math.max(...src.map((l) => l.box.y + l.box.h));
    head = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (!headish.length) head = { x: x0 - head.w * 0.4, y: y0 - head.h * 1.2, w: head.w * 1.8, h: head.h * 2.6 };
  }
  // unnamed layers whose middle is on the head, above the lowest head layer, go with the head
  const firstHead = layers.findIndex((l) => ON_HEAD.has(l.role.part) && l.role.part !== "hairBack");
  layers.forEach((l, i) => {
    if (ON_HEAD.has(l.role.part)) l.onHead = true;
    else if (l.role.part === "other" && firstHead >= 0 && i > firstHead) {
      const cx = l.box.x + l.box.w / 2,
        cy = l.box.y + l.box.h / 2;
      l.onHead = cx > head.x && cx < head.x + head.w && cy > head.y && cy < head.y + head.h;
    }
  });
  return { name, width, height, layers, head, pivot: { x: head.x + head.w / 2, y: head.y + head.h * 0.92 } };
}

const canvasOf = (w: number, hh: number) => {
  const c = document.createElement("canvas");
  c.width = Math.max(1, w);
  c.height = Math.max(1, hh);
  return c;
};

/** A PSD as a puppet (groups flattened, their names kept as a path). */
export async function puppetFromPsd(bytes: Uint8Array, name: string): Promise<Puppet> {
  const { readPsd } = await import("ag-psd");
  const psd = readPsd(bytes, { useImageData: true, skipThumbnail: true, logMissingFeatures: false });
  const raw: RawLayer[] = [];
  type L = { name?: string; hidden?: boolean; children?: L[]; imageData?: ImageData | { width: number; height: number; data: Uint8ClampedArray }; left?: number; top?: number; opacity?: number };
  const walk = (list: L[] | undefined, path: string, hidden: boolean) => {
    for (const l of list ?? []) {
      const n = path ? `${path}/${l.name ?? ""}` : (l.name ?? "");
      if (l.children) {
        walk(l.children, n, hidden || !!l.hidden);
        continue;
      }
      const id = l.imageData;
      if (!id || !id.width || !id.height) continue;
      const c = canvasOf(id.width, id.height);
      const ctx = c.getContext("2d")!;
      ctx.putImageData(new ImageData(new Uint8ClampedArray(id.data), id.width, id.height), 0, 0);
      if (l.opacity !== undefined && l.opacity < 1) {
        const c2 = canvasOf(id.width, id.height);
        const x2 = c2.getContext("2d")!;
        x2.globalAlpha = l.opacity;
        x2.drawImage(c, 0, 0);
        raw.push({ name: n, img: c2, x: l.left ?? 0, y: l.top ?? 0, visible: !(hidden || l.hidden) });
      } else raw.push({ name: n, img: c, x: l.left ?? 0, y: l.top ?? 0, visible: !(hidden || l.hidden) });
    }
  };
  walk(psd.children as L[], "", false);
  return puppetOf(name, psd.width, psd.height, raw);
}

/** PNG files (each a layer, its file name its part), stacked in the given order. */
export async function puppetFromPngs(files: { name: string; bytes: Uint8Array }[], name: string): Promise<Puppet> {
  const raw: RawLayer[] = [];
  let w = 0,
    hh = 0;
  for (const f of files) {
    const bmp = await createImageBitmap(new Blob([f.bytes as BlobPart], { type: "image/png" }));
    const c = canvasOf(bmp.width, bmp.height);
    c.getContext("2d")!.drawImage(bmp, 0, 0);
    w = Math.max(w, bmp.width);
    hh = Math.max(hh, bmp.height);
    raw.push({ name: f.name.replace(/\.[a-z0-9]+$/i, ""), img: c, x: 0, y: 0, visible: !/закр|clos|open|откр|(^|[^a-z])(a|i|u|e|o|aa|ih|ou|ee|oh)$/i.test(f.name.replace(/\.[a-z0-9]+$/i, "")) });
  }
  return puppetOf(name, w, hh, raw);
}

// ------------------------------------------------------------ moving it

/** A damped spring (hair, ears, the tail): follows `target` with some lag and swing. */
class Spring {
  v = 0;
  x = 0;
  step(target: number, dt: number, k = 60, damp = 9) {
    const a = (target - this.x) * k - this.v * damp;
    this.v += a * dt;
    this.x += this.v * dt;
    return this.x;
  }
}

export interface PuppetOpts {
  /** how far the head turns (1: as tracked) */
  motion: number;
  hairPhysics: boolean;
  idle: boolean;
}

/** An arm and/or hand on one side: where the shoulder is, where the arm ends and where the hand rests. */
interface Limb {
  shoulder: { x: number; y: number } | null;
  /** the arm's far end (its bottom middle) */
  end: { x: number; y: number } | null;
  /** the hand's middle (the arm's end when there is no hand) */
  rest: { x: number; y: number };
}

export class PuppetRig {
  private hairX = new Spring();
  private hairY = new Spring();
  private hairR = new Spring();
  private lastYaw = 0;
  private lastRoll = 0;
  /** where each hand has moved from its rest (eased) */
  private handPos: Record<Side, { x: number; y: number }> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
  private limbs: Record<Side, Limb | null>;
  constructor(public p: Puppet) {
    const limb = (s: Side): Limb | null => {
      const arm = p.layers.find((l) => l.role.part === "arm" && (l.role.side ?? "L") === s);
      const hand = p.layers.find((l) => l.role.part === "hand" && (l.role.side ?? "L") === s);
      if (!arm && !hand) return null;
      const shoulder = arm ? { x: arm.box.x + arm.box.w / 2, y: arm.box.y + Math.min(arm.box.w, arm.box.h) * 0.35 } : null;
      const end = arm ? { x: arm.box.x + arm.box.w / 2, y: arm.box.y + arm.box.h } : null;
      const rest = hand ? { x: hand.box.x + hand.box.w / 2, y: hand.box.y + hand.box.h / 2 } : end!;
      return { shoulder, end, rest };
    };
    this.limbs = { L: limb("L"), R: limb("R") };
  }

  /**
   * Draws the puppet at state `st` into `ctx`, whose transform already maps the puppet's picture to the output.
   * `t` seconds (breathing), `dt` since the last draw.
   */
  draw(ctx: CanvasRenderingContext2D, st: RigState, t: number, dt: number, o: PuppetOpts) {
    const p = this.p;
    const hw = p.head.w;
    const m = o.motion;
    // the head: the yaw slides the front parts sideways (+ the avatar's left is the screen's right as it faces us)
    const yaw = Math.max(-0.8, Math.min(0.8, st.yaw * m));
    const pitch = Math.max(-0.6, Math.min(0.6, st.pitch * m));
    const roll = Math.max(-0.6, Math.min(0.6, st.roll * m));
    const slide = -Math.sin(yaw) * hw * 0.16;
    const nod = -Math.sin(pitch) * p.head.h * 0.1;
    const breathe = o.idle ? Math.sin(t * 2 * Math.PI * 0.25) : 0;
    const bodyRoll = st.body.roll * 0.4 * m + roll * 0.1;
    // the hair's lag: a quick turn leaves it behind
    const dYaw = dt > 0 ? (yaw - this.lastYaw) / dt : 0,
      dRoll = dt > 0 ? (roll - this.lastRoll) / dt : 0;
    this.lastYaw = yaw;
    this.lastRoll = roll;
    const step = Math.min(dt, 0.05);
    const hx = o.hairPhysics ? this.hairX.step(-dYaw * hw * 0.012, step) : 0;
    const hy = o.hairPhysics ? this.hairY.step(breathe * 1.5, step) : 0;
    const hr = o.hairPhysics ? this.hairR.step(-dRoll * 0.03 + Math.sin(t * 1.3) * (o.idle ? 0.008 : 0), step, 40, 6) : 0;
    const blinkL = st.blinkL,
      blinkR = st.blinkR;
    const mouth = st.mouth;
    const vowel = (["aa", "ih", "ou", "ee", "oh"] as const).reduce((a, b) => (mouth[b] > mouth[a] ? b : a), "aa" as "aa" | "ih" | "ou" | "ee" | "oh");
    const hasVowels = p.layers.some((l) => l.role.part === "mouth" && l.role.variant && "aa ih ou ee oh".includes(l.role.variant));
    const hasOpen = p.layers.some((l) => l.role.part === "mouth" && l.role.variant === "open");
    const hasClosedEye = (s: Side | null) => p.layers.some((l) => l.role.part === "eyeClosed" && (l.role.side === s || l.role.side === null));
    const open = mouth.open;
    const mouthOpen = open > 0.18;

    // the hands: the camera's place of each as a place in this picture (the person's head, about a third of the
    // camera's picture high with its middle at 0.4, is the puppet's head); then each arm turns to reach its hand
    const k0 = p.head.h / 0.32;
    const reach: Record<Side, { w: number; ang: number; len: number; a0: number }> = { L: { w: 0, ang: 0, len: 1, a0: 0 }, R: { w: 0, ang: 0, len: 1, a0: 0 } };
    for (const s of ["L", "R"] as Side[]) {
      const lb = this.limbs[s];
      if (!lb) continue;
      const w = st.handW[s] > 0 || st.armW[s] > 0 ? st.handW[s] : 0;
      const at = st.hands[s].at;
      const tx = p.pivot.x + (at[0] - 0.5) * k0 - lb.rest.x,
        ty = p.head.y + p.head.h / 2 + (at[1] - 0.4) * k0 - lb.rest.y;
      const k = Math.min(1, dt * 12);
      const hp = this.handPos[s];
      hp.x += (tx * w - hp.x) * k;
      hp.y += (ty * w - hp.y) * k;
      reach[s].w = w;
      if (lb.shoulder && lb.end) {
        // the arm: about its shoulder toward the hand, as long as it needs (within reason: it has no elbow)
        const v0x = lb.end.x - lb.shoulder.x,
          v0y = lb.end.y - lb.shoulder.y;
        const v1x = v0x + hp.x,
          v1y = v0y + hp.y;
        const l0 = Math.hypot(v0x, v0y) || 1;
        const len = Math.max(0.5, Math.min(1.25, Math.hypot(v1x, v1y) / l0));
        const a0 = Math.atan2(v0y, v0x);
        const ang = Math.atan2(v1y, v1x) - a0;
        reach[s] = { w, ang, len, a0 };
        // the hand stays at the arm's end (where the arm could reach)
        const a1 = a0 + ang;
        hp.x = lb.shoulder.x + Math.cos(a1) * l0 * len - lb.end.x;
        hp.y = lb.shoulder.y + Math.sin(a1) * l0 * len - lb.end.y;
      }
    }

    const body = () => {
      ctx.translate(p.pivot.x, p.height);
      ctx.rotate(bodyRoll * 0.3);
      ctx.scale(1, 1 + breathe * 0.006);
      ctx.translate(-p.pivot.x, -p.height);
    };
    const headTf = () => {
      body();
      ctx.translate(p.pivot.x, p.pivot.y);
      ctx.rotate(-roll);
      ctx.translate(0, nod);
      ctx.scale(1 - Math.abs(Math.sin(yaw)) * 0.05, 1 - Math.abs(Math.sin(pitch)) * 0.04);
      ctx.translate(-p.pivot.x, -p.pivot.y);
    };

    for (const l of p.layers) {
      const r = l.role;
      // which variants show
      if (r.part === "eyeClosed") {
        const b = r.side === "R" ? blinkR : r.side === "L" ? blinkL : Math.max(blinkL, blinkR);
        if (b < 0.55) continue;
      }
      if (r.part === "eye" || r.part === "pupil") {
        const b = r.side === "R" ? blinkR : r.side === "L" ? blinkL : Math.max(blinkL, blinkR);
        if (hasClosedEye(r.side) && b >= 0.55) continue;
      }
      if (r.part === "mouth") {
        const v = r.variant ?? "closed";
        let show: boolean;
        if (!mouthOpen) show = v === "closed";
        else if (hasVowels) show = v === vowel;
        else if (hasOpen) show = v === "open";
        else show = v === "closed";
        if (!show) continue;
      } else if (!l.visible && r.part !== "eyeClosed" && r.part !== "hand" && r.part !== "arm") continue;
      ctx.save();
      if (l.onHead) {
        headTf();
        const depth = DEPTH[r.part];
        ctx.translate(slide * depth, -Math.sin(pitch) * p.head.h * 0.05 * depth);
        if (r.part === "hairFront" || r.part === "hairBack") {
          // hair hangs from the top of the head
          const sway = r.part === "hairBack" ? 1.3 : 1;
          ctx.translate(p.pivot.x, p.head.y);
          ctx.rotate(hr * sway);
          ctx.translate(-p.pivot.x, -p.head.y);
          ctx.translate(hx * sway, hy * 0.3);
        } else if (r.part === "ear") {
          // an ear swings about its own base
          const bx = l.box.x + l.box.w / 2,
            by = l.box.y + l.box.h;
          ctx.translate(bx, by);
          ctx.rotate(hr * 1.5 + (o.idle ? Math.sin(t * 0.9 + (r.side === "L" ? 0 : 1.7)) * 0.025 : 0));
          ctx.translate(-bx, -by);
        }
      } else if (r.part === "tail") {
        body();
        // the tail swings about its root (the end nearest the body's middle, low down)
        const rx = Math.abs(l.box.x - p.pivot.x) < Math.abs(l.box.x + l.box.w - p.pivot.x) ? l.box.x : l.box.x + l.box.w,
          ry = l.box.y + l.box.h;
        ctx.translate(rx, ry);
        ctx.rotate(Math.sin(t * 2.2) * (o.idle ? 0.08 : 0) + hr * 1.5);
        ctx.translate(-rx, -ry);
      } else if (r.part === "arm") {
        body();
        const s: Side = r.side ?? "L";
        const lb = this.limbs[s];
        const rc = reach[s];
        if (lb?.shoulder) {
          ctx.translate(lb.shoulder.x, lb.shoulder.y);
          ctx.rotate(rc.ang + rc.a0);
          ctx.scale(rc.len, 1);
          ctx.rotate(-rc.a0);
          ctx.translate(-lb.shoulder.x, -lb.shoulder.y);
        }
        if (rc.w < 0.05 && !l.visible) {
          ctx.restore();
          continue;
        }
      } else if (r.part === "hand") {
        body();
        const s: Side = r.side ?? "L";
        const hp = this.handPos[s];
        const rc = reach[s];
        ctx.translate(hp.x, hp.y);
        // the hand turns with its arm
        if (this.limbs[s]?.shoulder) {
          const cx = l.box.x + l.box.w / 2,
            cy = l.box.y + l.box.h / 2;
          ctx.translate(cx, cy);
          ctx.rotate(rc.ang);
          ctx.translate(-cx, -cy);
        }
        if (rc.w < 0.05 && !l.visible) {
          ctx.restore();
          continue;
        }
      } else body();
      // the part's own movement
      const cx = l.box.x + l.box.w / 2,
        cy = l.box.y + l.box.h / 2;
      if (r.part === "eye" && !hasClosedEye(r.side)) {
        const b = r.side === "R" ? blinkR : r.side === "L" ? blinkL : Math.max(blinkL, blinkR);
        ctx.translate(cx, cy + l.box.h * 0.25);
        ctx.scale(1, Math.max(0.08, 1 - b));
        ctx.translate(-cx, -(cy + l.box.h * 0.25));
      }
      if (r.part === "pupil") {
        const b = r.side === "R" ? blinkR : r.side === "L" ? blinkL : Math.max(blinkL, blinkR);
        ctx.translate(-st.lookX * l.box.w * 0.24, -st.lookY * l.box.h * 0.18);
        if (!hasClosedEye(r.side)) {
          ctx.translate(cx, cy + l.box.h * 0.25);
          ctx.scale(1, Math.max(0.05, 1 - b));
          ctx.translate(-cx, -(cy + l.box.h * 0.25));
        }
      }
      if (r.part === "brow") ctx.translate(0, (-st.browUp + st.browDown * 0.6) * p.head.h * 0.035);
      if (r.part === "mouth") {
        // one picture for every shape: stretch it open; a vowel picture: grow it with the opening
        const v = r.variant ?? "closed";
        const sy = v === "closed" ? 1 + (mouthOpen && !hasOpen && !hasVowels ? open * 2.2 : 0) : 0.6 + open * 0.6;
        const sx = v === "closed" ? 1 + (mouth.ee + mouth.ih) * 0.25 - (mouth.ou + mouth.oh) * 0.25 : 1;
        ctx.translate(cx, l.box.y);
        ctx.scale(sx, sy);
        ctx.translate(-cx, -l.box.y);
      }
      ctx.drawImage(l.img, l.x, l.y);
      ctx.restore();
    }
  }
}

/**
 * The part of a puppet's picture a framing shows, centred on the head across and, but for "head", standing on the
 * picture's bottom edge (the body is cut by the frame, never floating above it). `bottom`: put the box's lower edge on
 * the output's.
 */
export function puppetView(p: Puppet, framing: "head" | "bust" | "full"): { x: number; y: number; w: number; h: number; bottom: boolean } {
  const ls = p.layers.filter((l) => l.visible || l.role.part === "hand" || l.role.part === "arm");
  const top = ls.length ? Math.min(...ls.map((l) => l.box.y)) : 0;
  const end = ls.length ? Math.max(...ls.map((l) => l.box.y + l.box.h)) : p.height;
  const left = ls.length ? Math.min(...ls.map((l) => l.box.x)) : 0;
  const right = ls.length ? Math.max(...ls.map((l) => l.box.x + l.box.w)) : p.width;
  const cx = p.pivot.x,
    hd = p.head;
  if (framing === "head") {
    const y0 = Math.max(top, hd.y - hd.h * 0.5) - hd.h * 0.06,
      y1 = hd.y + hd.h * 1.3;
    const w = hd.w * 1.9;
    return { x: cx - w / 2, y: y0, w, h: y1 - y0, bottom: false };
  }
  if (framing === "bust") {
    const y0 = Math.max(top, hd.y - hd.h * 0.5) - hd.h * 0.08;
    const y1 = Math.min(end, hd.y + hd.h * 2.05);
    const w = Math.max(hd.w * 1.6, Math.min(right - left, hd.w * 2.4));
    return { x: cx - w / 2, y: y0, w, h: y1 - y0, bottom: y1 >= end - 1 };
  }
  const pad = (end - top) * 0.04;
  const w = Math.max(right - cx, cx - left) * 2 + pad * 2;
  return { x: cx - w / 2, y: top - pad, w, h: end - top + pad, bottom: true };
}

// ------------------------------------------------------------ the built-in one

/** "Neko": a drawn cat-eared girl, made here (no file), as an example of the layers a PSD needs. */
export function nekoPuppet(): Puppet {
  const W = 1000,
    H = 1200;
  const raw: RawLayer[] = [];
  const layer = (name: string, draw: (c: CanvasRenderingContext2D) => void, visible = true) => {
    const c = canvasOf(W, H);
    const ctx = c.getContext("2d")!;
    ctx.lineJoin = ctx.lineCap = "round";
    draw(ctx);
    raw.push({ name, img: c, x: 0, y: 0, visible });
  };
  const hair = "#3b2d58",
    hairHi = "#6a5796",
    hairDark = "#271d3d",
    skin = "#ffe8db",
    skinShade = "#f5cdbd",
    line = "#2b1f36",
    hoodie = "#8d7bf3",
    hoodieDark = "#6b58d8",
    hoodieLight = "#b3a8ff",
    innerEar = "#f7b8cc";
  const ell = (c: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, fill: string, rot = 0) => {
    c.beginPath();
    c.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
    c.fillStyle = fill;
    c.fill();
  };
  /** the same shape on the other side (the picture's middle is x = 500) */
  const both = (c: CanvasRenderingContext2D, f: (c: CanvasRenderingContext2D) => void) => {
    f(c);
    c.save();
    c.translate(W, 0);
    c.scale(-1, 1);
    f(c);
    c.restore();
  };

  /** the body's lift (a short neck under the chin) */
  const up = (c: CanvasRenderingContext2D) => c.translate(0, -48);
  // ---- behind everything
  layer("Tail", (c) => {
    up(c);
    c.strokeStyle = hair;
    c.lineWidth = 46;
    c.beginPath();
    c.moveTo(610, 1060);
    c.bezierCurveTo(800, 1090, 910, 980, 880, 850);
    c.quadraticCurveTo(866, 790, 820, 800);
    c.stroke();
    c.strokeStyle = hairHi;
    c.lineWidth = 10;
    c.beginPath();
    c.moveTo(760, 1050);
    c.bezierCurveTo(850, 1020, 890, 950, 878, 880);
    c.stroke();
    // a light tip
    ell(c, 826, 802, 26, 24, "#efe6ff");
  });
  layer("Hair back", (c) => {
    c.fillStyle = hair;
    c.beginPath();
    c.moveTo(285, 440);
    c.bezierCurveTo(240, 160, 760, 160, 715, 440);
    c.bezierCurveTo(745, 600, 790, 760, 772, 930);
    c.quadraticCurveTo(735, 900, 700, 945);
    c.quadraticCurveTo(660, 905, 620, 940);
    c.lineTo(380, 940);
    c.quadraticCurveTo(340, 905, 300, 945);
    c.quadraticCurveTo(265, 900, 228, 930);
    c.bezierCurveTo(210, 760, 255, 600, 285, 440);
    c.fill();
    // shade where the head is (the hair's inside)
    ell(c, 500, 640, 190, 230, hairDark);
  });

  // ---- the body
  layer("Body", (c) => {
    up(c);
    c.fillStyle = hoodie;
    c.beginPath();
    c.moveTo(225, 1260);
    c.bezierCurveTo(215, 950, 290, 815, 430, 790);
    c.lineTo(570, 790);
    c.bezierCurveTo(710, 815, 785, 950, 775, 1260);
    c.closePath();
    c.fill();
    // the hood lying round the neck
    c.fillStyle = hoodieDark;
    c.beginPath();
    c.moveTo(380, 800);
    c.bezierCurveTo(390, 760, 610, 760, 620, 800);
    c.bezierCurveTo(600, 860, 400, 860, 380, 800);
    c.fill();
    // strings
    c.strokeStyle = hoodieLight;
    c.lineWidth = 8;
    c.beginPath();
    c.moveTo(462, 835);
    c.quadraticCurveTo(452, 900, 458, 950);
    c.moveTo(538, 835);
    c.quadraticCurveTo(548, 900, 542, 950);
    c.stroke();
    ell(c, 458, 958, 9, 11, hoodieLight);
    ell(c, 542, 958, 9, 11, hoodieLight);
    // the pocket and a paw print
    c.fillStyle = hoodieDark;
    c.beginPath();
    c.moveTo(356, 1260);
    c.lineTo(380, 1080);
    c.quadraticCurveTo(500, 1060, 620, 1080);
    c.lineTo(644, 1260);
    c.fill();
    ell(c, 500, 1000, 22, 18, hoodieLight);
    for (const [dx, dy] of [
      [-26, -26],
      [-9, -38],
      [9, -38],
      [26, -26],
    ])
      ell(c, 500 + dx, 1000 + dy, 8, 9, hoodieLight);
  });
  layer("Neck", (c) => {
    c.fillStyle = skinShade;
    c.beginPath();
    c.moveTo(458, 620);
    c.lineTo(542, 620);
    c.lineTo(546, 748);
    c.quadraticCurveTo(500, 770, 454, 748);
    c.closePath();
    c.fill();
  });

  // ---- the head
  for (const [side, flip] of [
    ["R", false],
    ["L", true],
  ] as const)
    layer(`Ear ${side}`, (c) => {
      if (flip) {
        c.translate(W, 0);
        c.scale(-1, 1);
      }
      c.fillStyle = hair;
      c.strokeStyle = hair;
      c.lineWidth = 18;
      c.beginPath();
      c.moveTo(305, 330);
      c.lineTo(292, 125);
      c.lineTo(430, 250);
      c.closePath();
      c.fill();
      c.stroke();
      c.fillStyle = innerEar;
      c.beginPath();
      c.moveTo(322, 300);
      c.lineTo(314, 175);
      c.lineTo(398, 255);
      c.closePath();
      c.fill();
    });
  layer("Face", (c) => {
    c.fillStyle = skin;
    c.beginPath();
    c.moveTo(302, 440);
    c.bezierCurveTo(302, 250, 698, 250, 698, 440);
    c.bezierCurveTo(698, 560, 640, 655, 500, 690);
    c.bezierCurveTo(360, 655, 302, 560, 302, 440);
    c.fill();
  });
  layer("Blush", (c) => {
    ell(c, 392, 592, 40, 16, "rgba(255,128,150,0.42)");
    ell(c, 608, 592, 40, 16, "rgba(255,128,150,0.42)");
  });
  layer("Nose", (c) => {
    c.strokeStyle = "#e3a593";
    c.lineWidth = 6;
    c.beginPath();
    c.moveTo(502, 572);
    c.lineTo(497, 582);
    c.stroke();
  });
  // the avatar's left eye is on the screen's right (it faces us)
  for (const [side, x, dir] of [
    ["L", 588, 1],
    ["R", 412, -1],
  ] as const) {
    layer(`Eye ${side}`, (c) => {
      ell(c, x, 515, 50, 56, "#ffffff");
      // the upper lid's lashes, thick, with a flick at the outer corner
      c.strokeStyle = line;
      c.lineWidth = 12;
      c.beginPath();
      c.ellipse(x, 515, 52, 58, 0, Math.PI * 1.08, Math.PI * 1.92);
      c.stroke();
      c.beginPath();
      const ox = x + dir * 50,
        oy = 500;
      c.moveTo(ox, oy);
      c.lineTo(ox + dir * 16, oy - 12);
      c.stroke();
      c.lineWidth = 5;
      c.beginPath();
      c.ellipse(x, 515, 46, 54, 0, Math.PI * 0.3, Math.PI * 0.7);
      c.stroke();
    });
    layer(`Pupil ${side}`, (c) => {
      const g = c.createLinearGradient(0, 480, 0, 570);
      g.addColorStop(0, "#4b2f9a");
      g.addColorStop(1, "#9a72f0");
      c.fillStyle = g;
      c.beginPath();
      c.ellipse(x, 525, 33, 43, 0, 0, Math.PI * 2);
      c.fill();
      ell(c, x, 530, 16, 24, "#24153f");
      ell(c, x - 13, 506, 11, 12, "#ffffff");
      ell(c, x + 13, 548, 5, 5, "rgba(255,255,255,0.85)");
    });
    layer(
      `Eye ${side} closed`,
      (c) => {
        // a happy shut eye: a curve with the lashes' flick
        c.strokeStyle = line;
        c.lineWidth = 11;
        c.beginPath();
        c.moveTo(x - 50, 520);
        c.quadraticCurveTo(x, 552, x + 50, 520);
        c.moveTo(x + dir * 50, 520);
        c.lineTo(x + dir * 64, 510);
        c.stroke();
      },
      false,
    );
    layer(`Brow ${side}`, (c) => {
      c.strokeStyle = hairDark;
      c.lineWidth = 9;
      c.beginPath();
      c.moveTo(x - 36, 428);
      c.quadraticCurveTo(x, 414, x + 36, 426);
      c.stroke();
    });
  }
  layer("Mouth closed", (c) => {
    c.strokeStyle = line;
    c.lineWidth = 6;
    c.beginPath();
    c.moveTo(472, 624);
    c.quadraticCurveTo(486, 640, 500, 626);
    c.quadraticCurveTo(514, 640, 528, 624);
    c.stroke();
  });
  const mouth = (name: string, rx: number, ry: number) =>
    layer(
      name,
      (c) => {
        c.save();
        c.beginPath();
        c.ellipse(500, 636, rx, ry, 0, 0, Math.PI * 2);
        c.fillStyle = "#6e2236";
        c.fill();
        c.clip();
        ell(c, 500, 636 + ry * 0.75, rx * 0.75, ry * 0.55, "#ff8ea4");
        c.restore();
        c.strokeStyle = line;
        c.lineWidth = 5;
        c.beginPath();
        c.ellipse(500, 636, rx, ry, 0, 0, Math.PI * 2);
        c.stroke();
      },
      false,
    );
  mouth("Mouth A", 30, 28);
  mouth("Mouth I", 36, 11);
  mouth("Mouth U", 14, 16);
  mouth("Mouth E", 34, 18);
  mouth("Mouth O", 22, 26);
  layer("Hair front", (c) => {
    c.fillStyle = hair;
    // the fringe: the cap over the head, its edge in pointed locks
    c.beginPath();
    c.moveTo(292, 470);
    c.bezierCurveTo(232, 160, 768, 160, 708, 470);
    const locks: [number, number, number, number][] = [
      [684, 410, 664, 388],
      [654, 425, 632, 458],
      [618, 410, 590, 380],
      [574, 420, 548, 452],
      [532, 402, 506, 372],
      [490, 420, 464, 456],
      [446, 408, 420, 380],
      [404, 420, 378, 458],
      [362, 410, 338, 390],
      [318, 425, 292, 470],
    ];
    for (const [qx, qy, x, y] of locks) c.quadraticCurveTo(qx, qy, x, y);
    c.fill();
    // locks down the sides of the face (they hide its edges when the head turns)
    both(c, (c) => {
      c.beginPath();
      c.moveTo(300, 360);
      c.bezierCurveTo(262, 470, 262, 610, 300, 715);
      c.quadraticCurveTo(318, 660, 336, 600);
      c.bezierCurveTo(330, 520, 338, 450, 350, 400);
      c.closePath();
      c.fill();
    });
    // a shine and the tuft on top
    c.strokeStyle = hairHi;
    c.lineWidth = 12;
    c.beginPath();
    c.moveTo(380, 282);
    c.quadraticCurveTo(450, 250, 520, 252);
    c.stroke();
    c.lineWidth = 7;
    c.beginPath();
    c.moveTo(560, 262);
    c.quadraticCurveTo(590, 268, 610, 284);
    c.stroke();
    c.strokeStyle = hair;
    c.lineWidth = 12;
    c.beginPath();
    c.moveTo(498, 230);
    c.quadraticCurveTo(512, 150, 572, 168);
    c.stroke();
  });

  // ---- arms (sleeves hanging at the sides, turned about the shoulder toward the hands) and the hands
  for (const [side, flip] of [
    ["R", false],
    ["L", true],
  ] as const) {
    layer(`Arm ${side}`, (c) => {
      up(c);
      if (flip) {
        c.translate(W, 0);
        c.scale(-1, 1);
      }
      c.fillStyle = hoodie;
      c.beginPath();
      c.moveTo(222, 860);
      c.bezierCurveTo(222, 800, 318, 800, 318, 860);
      c.lineTo(312, 1100);
      c.lineTo(228, 1100);
      c.closePath();
      c.fill();
      // the fold toward the body and the cuff
      c.strokeStyle = hoodieDark;
      c.lineWidth = 7;
      c.beginPath();
      c.moveTo(300, 880);
      c.quadraticCurveTo(306, 980, 298, 1060);
      c.stroke();
      c.fillStyle = hoodieDark;
      c.beginPath();
      c.moveTo(226, 1072);
      c.lineTo(314, 1072);
      c.lineTo(312, 1104);
      c.lineTo(228, 1104);
      c.closePath();
      c.fill();
    });
    layer(`Hand ${side}`, (c) => {
      up(c);
      if (flip) {
        c.translate(W, 0);
        c.scale(-1, 1);
      }
      // a paw-ish mitten hanging from the cuff, the thumb toward the body
      ell(c, 270, 1138, 36, 40, skin);
      ell(c, 304, 1120, 13, 20, skin, -0.5);
      c.strokeStyle = skinShade;
      c.lineWidth = 5;
      c.beginPath();
      c.moveTo(254, 1150);
      c.lineTo(254, 1172);
      c.moveTo(270, 1154);
      c.lineTo(270, 1177);
      c.moveTo(286, 1150);
      c.lineTo(286, 1172);
      c.stroke();
    });
  }
  return puppetOf("Neko", W, H, raw);
}
