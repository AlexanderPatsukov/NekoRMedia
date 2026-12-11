// 3D title templates: a word made of 3D letters with a look (metal, neon, stone, clean) and an entrance (the letters
// one after another), lit and framed by a camera that eases in. Made as a scene of its own: rendered see-through and
// put on the timeline at the playhead in one go, or opened in the 3D tab to change.
import { t, type I18nKey } from "../i18n";
import { placeMedia, importPaths, findFreeTrack } from "../media";
import { workDir } from "../paint/io";
import { S, commit as commitVideo, emit, snapshot as snapVideo } from "../store";
import { dialog, h, icon, select, timecode, toast } from "../ui";
import { setKey, type Ease, type Track } from "./anim";
import { cameraObj, defaultMat, lightObj, lookAt, meshObj, type MatData, type Obj3, type Scene3 } from "./model";
import { plane, type V3 } from "./mesh";
import { renderAnimation, type Job } from "./render";
import { loadFont, textMesh, defaultText } from "./text3d";
import { fontFamilies } from "../fonts";

export type TitleLook = "metal" | "neon" | "stone" | "clean";
export const TITLE_LOOKS: [TitleLook, I18nKey][] = [
  ["metal", "m3.ti.metal"],
  ["neon", "m3.ti.neon"],
  ["stone", "m3.ti.stone"],
  ["clean", "m3.ti.clean"],
];

export interface TitleOpts {
  text: string;
  look: TitleLook;
  font: string;
  /** seconds */
  dur: number;
  /** each letter on its own (otherwise the word as one) */
  letters: boolean;
  w: number;
  h: number;
  fps: number;
}

const LOOK: Record<TitleLook, { mat: Partial<MatData>; depth: number; bevel: number; world: string; strength: number }> = {
  metal: { mat: { color: "#e2b64b", metal: 1, rough: 0.22, clearcoat: 0.4 }, depth: 0.28, bevel: 0.035, world: "#6d7079", strength: 1.2 },
  neon: { mat: { color: "#1a0f22", emissive: "#ff3fd8", emit: 3.2, rough: 0.4 }, depth: 0.12, bevel: 0.015, world: "#0b0b12", strength: 0.3 },
  stone: { mat: { color: "#8f8b84", rough: 0.92 }, depth: 0.4, bevel: 0.05, world: "#7b8088", strength: 0.9 },
  clean: { mat: { color: "#f3f3f1", rough: 0.55 }, depth: 0.2, bevel: 0.025, world: "#c9ccd2", strength: 1 },
};

/** Builds the title's scene (the letters' meshes made from the font). */
export async function titleScene(o: TitleOpts): Promise<Scene3> {
  const look = LOOK[o.look];
  const font = await loadFont(o.font);
  const size = 1;
  const text = o.text.trim() || "Title";
  const parts = o.letters ? [...text] : [text];
  const adv = (s: string) => (font.getAdvanceWidth(s, size) || size * 0.5);
  const total = adv(text);
  const objs: Obj3[] = [];
  const tracks: Track[] = [];
  const frames = Math.max(12, Math.round(o.dur * o.fps));
  const key = (obj: string, prop: string, f: number, v: number[], e: Ease = "bezier") => {
    let tr = tracks.find((x) => x.obj === obj && x.prop === prop);
    if (!tr) tracks.push((tr = { obj, prop, keys: [] }));
    setKey(tr, f, v, e);
  };
  // the letters, laid out along the word as the font spaces them
  let x = -total / 2;
  let shown = 0;
  for (const p of parts) {
    const a = o.letters ? adv(p) : total;
    if (p.trim()) {
      const d = { ...defaultText(o.font), s: p, size, depth: look.depth, bevel: look.bevel, align: "center" as const };
      const m = await textMesh(d);
      const ob = meshObj(p, m, 30);
      ob.text = d;
      ob.mat = { ...defaultMat(), ...look.mat } as MatData;
      ob.pos = [x + a / 2, 0, 0];
      objs.push(ob);
      // the entrance: letter by letter, a short stagger apart
      const f0 = 1 + Math.round(shown * o.fps * 0.06);
      const f1 = f0 + Math.round(o.fps * 0.5);
      const home: V3 = [...ob.pos];
      if (o.look === "metal") {
        key(ob.id, "rot", f0, [-90, 0, 0]);
        key(ob.id, "rot", f1, [0, 0, 0]);
        key(ob.id, "pos", f0, [home[0], -0.35, 0]);
        key(ob.id, "pos", f1, home);
        key(ob.id, "scl", f0, [0.6, 0.6, 0.6]);
        key(ob.id, "scl", f1, [1, 1, 1]);
      } else if (o.look === "neon") {
        const fm = f0 + Math.round(o.fps * 0.25);
        key(ob.id, "scl", f0, [0, 0, 0]);
        key(ob.id, "scl", fm, [1.18, 1.18, 1.18]);
        key(ob.id, "scl", f1, [1, 1, 1]);
        key(ob.id, "mat.emit", f0, [0], "const");
        key(ob.id, "mat.emit", fm, [6]);
        key(ob.id, "mat.emit", f1 + 4, [look.mat.emit ?? 3]);
      } else if (o.look === "stone") {
        // falls in, bounces once, settles
        const hit = f0 + Math.round(o.fps * 0.35);
        key(ob.id, "pos", f0, [home[0], 3, 0], "linear");
        key(ob.id, "pos", hit, home, "linear");
        key(ob.id, "pos", hit + Math.round(o.fps * 0.12), [home[0], 0.18, 0]);
        key(ob.id, "pos", hit + Math.round(o.fps * 0.24), home);
        key(ob.id, "rot", f0, [0, 0, (shown % 2 ? 1 : -1) * 25]);
        key(ob.id, "rot", hit, [0, 0, 0]);
      } else {
        key(ob.id, "pos", f0, [home[0], -0.6, 0]);
        key(ob.id, "pos", f1, home);
        key(ob.id, "rot", f0, [0, 35, 0]);
        key(ob.id, "rot", f1, [0, 0, 0]);
        key(ob.id, "scl", f0, [1, 0, 1]);
        key(ob.id, "scl", f0 + 2, [1, 1, 1]);
      }
      shown++;
    }
    x += a;
  }
  // a floor that only catches the letters' shadows (the stone ones land on it)
  const floor = meshObj(t("m3.pl.floorName"), plane(40));
  floor.catcher = true;
  floor.pos = [0, o.look === "stone" ? 0 : -0.05, 0];
  if (o.look === "stone" || o.look === "clean") objs.push(floor);
  // lights: a key from the front side, a rim from behind, a soft fill
  const keyL = lightObj("Key", "area");
  keyL.pos = [-3, 3, 4];
  keyL.light!.power = o.look === "neon" ? 8 : 60;
  keyL.light!.size = 3;
  lookAt(keyL, [0, 0.3, 0]);
  const rim = lightObj("Rim", "spot");
  rim.pos = [2.5, 3, -3];
  rim.light!.power = o.look === "neon" ? 100 : 500;
  lookAt(rim, [0, 0.3, 0]);
  const fill = lightObj("Fill", "sun");
  fill.pos = [3, 2, 5];
  fill.light!.power = o.look === "neon" ? 0.2 : 1.2;
  fill.light!.shadow = o.look !== "neon";
  lookAt(fill, [0, 0, 0]);
  // the camera frames the word and eases in
  const cam = cameraObj("Camera");
  cam.cam!.fov = 30;
  const aspect = o.w / o.h;
  const halfW = (total / 2) * 1.25;
  const tanH = Math.tan((cam.cam!.fov * Math.PI) / 360) * aspect;
  const dist = Math.max(halfW / tanH, 0.9 / Math.tan((cam.cam!.fov * Math.PI) / 360));
  const target: V3 = [0, 0.35, 0];
  cam.pos = [0, 0.6, dist * 1.18];
  lookAt(cam, target);
  const r0 = [...cam.rot];
  key(cam.id, "pos", 1, [0, 0.6, dist * 1.18]);
  key(cam.id, "rot", 1, r0);
  const endCam: Obj3 = { ...cam, pos: [0, 0.45, dist] };
  lookAt(endCam, target);
  key(cam.id, "pos", frames, [0, 0.45, dist]);
  key(cam.id, "rot", frames, endCam.rot);
  return {
    name: text,
    objs: [...objs, keyL, rim, fill, cam],
    tracks,
    cam: cam.id,
    frame: frames,
    start: 1,
    end: frames,
    fps: o.fps,
    world: { color: look.world, strength: look.strength, showBg: false },
    render: { w: o.w, h: o.h, engine: "raster", samples: 64, bounces: 5, transparent: true, exposure: 0, tone: "agx" },
  };
}

/** Renders the title see-through and puts it on the timeline at the playhead. */
async function insertTitle(s: Scene3, job: Job): Promise<string> {
  const dir = await workDir();
  if (!dir) throw new Error(t("pt.noBackend"));
  const stamp = Date.now();
  const safe = s.name.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 30) || "title";
  const folder = `${dir}\\title_${safe}_${stamp}`;
  const video = `${dir}\\title_${safe}_${stamp}.webm`;
  await renderAnimation(s, folder, video, job);
  const before = snapVideo();
  const m = (await importPaths([video], true))[0];
  if (!m) throw new Error(video);
  const tr = findFreeTrack("video", S.time, S.time + m.duration);
  const made = placeMedia(m, S.time, tr);
  S.selClips = new Set(made.map((c) => c.id));
  commitVideo(before);
  emit("selection", "project", "media");
  toast(t("m3.ti.inserted", { tc: timecode(S.time, S.project.seq.fps) }));
  return video;
}

let lastOpts: Partial<TitleOpts> = {};

/** The 3D title window: text, look, font and length; insert into the video, or open in the 3D tab. */
export async function titleDialog(openInEditor: (s: Scene3) => void) {
  const textIn = h("input", { class: "inp", value: lastOpts.text ?? t("m3.ti.sample"), spellcheck: false }) as HTMLInputElement;
  let look: TitleLook = lastOpts.look ?? "metal";
  const looks = h("div", { class: "s3-tilooks" });
  const drawLooks = () =>
    looks.replaceChildren(
      ...TITLE_LOOKS.map(([id, k]) => h("button", { class: `s3-tilook s3-tilook-${id}${id === look ? " on" : ""}`, onclick: () => ((look = id), drawLooks()) }, h("b", {}, "Aa"), h("span", {}, t(k)))),
    );
  drawLooks();
  const fams = await fontFamilies().catch(() => [] as string[]);
  const fontSel = select((fams.length ? fams : ["Arial"]).map((f) => [f, f]), lastOpts.font ?? (fams.includes("Arial Black") ? "Arial Black" : "Arial"), () => {});
  const durIn = h("input", { class: "inp sm", type: "number", min: 1, max: 30, step: 0.5, value: lastOpts.dur ?? 4 }) as HTMLInputElement;
  const lettersIn = h("input", { type: "checkbox", class: "chk", checked: lastOpts.letters ?? true }) as HTMLInputElement;
  const status = h("div", { class: "s3-hint" });
  const opts = (): TitleOpts => {
    lastOpts = { text: textIn.value, look, font: fontSel.value, dur: Math.max(1, +durIn.value || 4), letters: lettersIn.checked };
    return { ...(lastOpts as TitleOpts), w: S.project.seq.width, h: S.project.seq.height, fps: S.project.seq.fps };
  };
  let job: Job | null = null;
  const insertBtn = h("button", { class: "btn primary" }, icon("send", 13), t("m3.ti.insert"));
  const openBtn = h("button", { class: "btn" }, icon("box", 13), t("m3.ti.open"));
  const d = dialog(
    t("m3.ti.title"),
    h(
      "div",
      { class: "form s3-tiform" },
      h("label", { class: "field" }, h("span", {}, t("m3.ti.text")), textIn),
      h("div", { class: "field" }, h("span", {}, t("m3.ti.look")), looks),
      h("label", { class: "field" }, h("span", {}, t("m3.ti.font")), fontSel),
      h("div", { class: "s3-btnrow" }, h("label", { class: "s3-trklbl" }, t("m3.ti.dur"), durIn, t("m3.ti.sec")), h("label", { class: "s3-trklbl" }, lettersIn, t("m3.ti.letters"))),
      status,
    ),
    [h("button", { class: "btn", onclick: () => ((job && (job.cancel = true)), d.close()) }, t("m3.cancel")), openBtn, insertBtn],
    () => job && (job.cancel = true),
  );
  textIn.addEventListener("keydown", (e) => e.stopPropagation());
  insertBtn.onclick = async () => {
    if (job) return;
    insertBtn.disabled = openBtn.disabled = true;
    job = { cancel: false, progress: (f, txt) => (status.textContent = `${t("m3.rendering")} ${Math.round(f * 100)}% ${txt}`) };
    try {
      status.textContent = t("m3.ti.making");
      const s = await titleScene(opts());
      await insertTitle(s, job);
      d.close();
    } catch (e) {
      if (!job?.cancel) status.textContent = String((e as Error)?.message ?? e);
    } finally {
      job = null;
      insertBtn.disabled = openBtn.disabled = false;
    }
  };
  openBtn.onclick = async () => {
    try {
      status.textContent = t("m3.ti.making");
      const s = await titleScene(opts());
      d.close();
      openInEditor(s);
    } catch (e) {
      status.textContent = String((e as Error)?.message ?? e);
    }
  };
  setTimeout(() => (textIn.focus(), textIn.select()), 0);
}
