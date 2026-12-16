// Translating in the page itself: its text (by the local model or Microsoft Translator), a picked piece of it, and the
// text drawn in its pictures (comics and manga: the model reads the picture, the page draws it again with the
// translation in the bubbles, names kept the same from page to page).
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { dialog, h, toast } from "../ui";
import { aiPrefs, chat, LANG_EN, parseJson, translateGoogle, translateMs, type Msg } from "./ai";
import { pageLib } from "./inpage";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The tab's page with our script in it: runs `call` (an expression on `L`, the script) there. */
export function inPage<T>(id: number, call: string): Promise<T> {
  const js = `(()=>{const k=Symbol.for("nekor.page");const L=globalThis[k]||(globalThis[k]=(${pageLib.toString()})());return ${call}})()`;
  return invoke<T>("browser_eval", { id, js });
}

/** letters of the language asked for (a part of the page already in it is left as it is) */
const SCRIPT: Record<string, string> = { ru: "\\p{Script=Cyrillic}", uk: "\\p{Script=Cyrillic}", ja: "[\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Han}]", ko: "\\p{Script=Hangul}", "zh-Hans": "\\p{Script=Han}" };

// ------------------------------------------------------------------ the page's text

interface Job {
  stop: boolean;
  url: string;
}
const jobs = new Map<number, Job>();
const watchers = new Set<() => void>();
export const onTranslate = (f: () => void) => watchers.add(f);
const changed = () => watchers.forEach((f) => f());
export const translating = (id: number) => jobs.has(id);

/** Translations of HTML pieces (their `<span n>` tags kept) by the chosen engine. */
async function translateHtml(list: string[], title: string, url: string): Promise<string[]> {
  const p = aiPrefs();
  if (p.engine === "ms") return translateMs(list, p.to);
  if (p.engine === "google") return translateGoogle(list, p.to);
  const lang = LANG_EN[p.to] ?? p.to;
  const input: Record<string, string> = {};
  list.forEach((x, i) => (input[String(i + 1)] = x));
  const sys =
    `You translate pieces of a web page into ${lang}. The user sends a JSON object of numbered pieces. Answer with ONLY a JSON object with the same keys and each piece translated. ` +
    `Keep every <span n="…"> tag around the words it wraps (they are the page's links and formatting); add no other markup. ` +
    `Keep names, code, numbers and addresses as they are. Natural, fluent ${lang}, the tone of the original. Do not explain. ` +
    `The page: "${title.slice(0, 120)}" at ${url.slice(0, 120)}.`;
  const a = await chat(
    [
      { role: "system", content: sys },
      { role: "user", content: JSON.stringify(input) },
    ],
    { fast: true, temperature: 0.1, max: Math.min(8000, 600 + Math.ceil(list.join("").length * 1.2)) },
  );
  const out = parseJson<Record<string, string> | string[]>(a.content);
  return list.map((orig, i) => {
    const v = Array.isArray(out) ? out[i] : out?.[String(i + 1)];
    return typeof v === "string" && v.trim() ? v : orig;
  });
}

/** Translates the tab's page and keeps translating what it adds, until `showOriginal` or another page. */
export async function translatePage(id: number, url: string, title: () => string) {
  if (jobs.has(id)) return;
  const job: Job = { stop: false, url };
  jobs.set(id, job);
  changed();
  const p = aiPrefs();
  const skip = SCRIPT[p.to] ?? null;
  let failed = 0;
  let idle = 0;
  try {
    while (!job.stop) {
      let got: { items: { k: number; html: string }[]; left: number };
      try {
        got = await inPage(id, `L.collect(40, ${JSON.stringify(skip)})`);
      } catch {
        break; // the page went
      }
      if (job.stop) break;
      if (!got.items.length) {
        // what the page adds later (more posts, a menu opening) is translated too
        await sleep(Math.min(4000, 800 + idle++ * 400));
        continue;
      }
      idle = 0;
      let out: string[];
      try {
        out = await translateHtml(
          got.items.map((x) => x.html),
          title(),
          url,
        );
        failed = 0;
      } catch (e) {
        if (++failed >= 2 || job.stop) {
          toast(tt("br.tr.failed", { e: String(e) }), "error");
          break;
        }
        await sleep(1500);
        continue;
      }
      if (job.stop) break;
      await inPage(id, `L.apply(${JSON.stringify(got.items.map((x, i) => ({ k: x.k, html: out[i] })))})`).catch(() => {});
    }
  } finally {
    if (jobs.get(id) === job) jobs.delete(id);
    changed();
  }
}

/** The page's own text back (and its pictures). */
export async function showOriginal(id: number) {
  const j = jobs.get(id);
  if (j) j.stop = true;
  jobs.delete(id);
  stopImages(id);
  changed();
  await inPage(id, "(L.restore(), L.dropImages())").catch(() => {});
}

/** A new page in the tab: what ran for the old one stops. */
export function pageChanged(id: number, url: string) {
  const j = jobs.get(id);
  if (j && j.url !== url) {
    j.stop = true;
    jobs.delete(id);
    changed();
  }
  // pictures go on on the same site (a reader that puts the next chapter's address up as it loads it)
  const m = picJobs.get(id);
  if (m && m.url !== url) {
    if (hostOf(url) === m.host) m.url = url;
    else {
      m.stop = true;
      picJobs.delete(id);
      changed();
    }
  }
}
export function tabClosed(id: number) {
  jobs.get(id) && (jobs.get(id)!.stop = true);
  picJobs.get(id) && (picJobs.get(id)!.stop = true);
  jobs.delete(id);
  picJobs.delete(id);
}

/** A piece of text the person picked, translated, in a window of its own. */
export async function translateSelection(text: string) {
  const p = aiPrefs();
  const out = h("div", { class: "br-tr-out busy" }, tt("br.tr.working"));
  const d = dialog(tt("br.tr.selTitle"), h("div", { class: "form br-tr-sel" }, h("div", { class: "br-tr-src" }, text.slice(0, 2000)), out), [
    h("button", { class: "btn", onclick: () => void navigator.clipboard.writeText(out.textContent ?? "").catch(() => {}) }, tt("br.tr.copy")),
    h("button", { class: "btn primary", onclick: () => d.close() }, tt("br.tr.close")),
  ]);
  try {
    let res: string;
    if (p.engine === "ms" && p.msKey) res = (await invoke<string[]>("translate_ms", { key: p.msKey, region: p.msRegion, texts: [text], to: p.to, html: false }))[0];
    else if (p.engine === "google") res = (await translateGoogle([text], p.to, false))[0];
    else {
      const lang = LANG_EN[p.to] ?? p.to;
      const a = await chat(
        [
          { role: "system", content: `Translate the user's text into ${lang}. Answer with the translation only. Natural, fluent ${lang}; keep names, code and numbers.` },
          { role: "user", content: text },
        ],
        { fast: true, temperature: 0.2 },
      );
      res = a.content;
    }
    out.classList.remove("busy");
    out.textContent = res;
  } catch (e) {
    out.classList.remove("busy");
    out.textContent = tt("br.tr.failed", { e: String(e) });
  }
}

// ------------------------------------------------------------------ pictures

/** What the translator knows about a site's comic: its characters' names and what was said lately. */
interface Story {
  names: Record<string, string>;
  lines: string[];
}
const STORY_KEY = "nv.browser.story";
function stories(): Record<string, Story> {
  try {
    return JSON.parse(localStorage.getItem(STORY_KEY) ?? "{}");
  } catch {
    return {};
  }
}
export function storyOf(host: string): Story {
  const s = stories()[host];
  return { names: s?.names && typeof s.names === "object" ? s.names : {}, lines: Array.isArray(s?.lines) ? s.lines : [] };
}
export function setStory(host: string, s: Story | null) {
  const all = stories();
  if (s) all[host] = { names: s.names, lines: s.lines.slice(-40) };
  else delete all[host];
  try {
    localStorage.setItem(STORY_KEY, JSON.stringify(all));
  } catch {}
}

interface Block {
  bbox: number[];
  kind?: string;
  text?: string;
  ru?: string;
}
interface PicInfo {
  k: number;
  x: number;
  y: number;
  w: number;
  h: number;
  vis: number;
  src: string;
  done: boolean;
  /** below the screen, next to come in sight */
  ahead: boolean;
}

interface Line {
  bbox: number[];
  text: string;
}

/** The model's lines of text, in its own grounding answer (`bbox_2d` in thousandths); read leniently, as it may stop mid-list. */
function linesOf(answer: string): Line[] {
  const out: Line[] = [];
  const re = /"bbox(?:_2d)?"\s*:\s*\[([^\]]+)\][^{}]*?"text(?:_content)?"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  for (const m of answer.matchAll(re)) {
    const bbox = m[1].split(",").map(Number);
    let text = m[2];
    try {
      text = JSON.parse(`"${m[2]}"`);
    } catch {}
    if (bbox.length === 4 && bbox.every(Number.isFinite) && text.trim()) out.push({ bbox, text: text.trim() });
  }
  return out;
}

/** Lines that sit together (one under another, or side by side for upright Japanese) make one block of text. */
function blocksOf(lines: Line[]): Block[] {
  const up = lines.map((_, i) => i);
  const root = (i: number): number => (up[i] === i ? i : (up[i] = root(up[i])));
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const [a1, b1, c1, d1] = lines[i].bbox;
      const [a2, b2, c2, d2] = lines[j].bbox;
      const h = Math.max(d1 - b1, d2 - b2);
      const w = Math.max(c1 - a1, c2 - a2);
      const ox = Math.min(c1, c2) - Math.max(a1, a2);
      const oy = Math.min(d1, d2) - Math.max(b1, b2);
      const tall = d1 - b1 > (c1 - a1) * 1.5 && d2 - b2 > (c2 - a2) * 1.5;
      const stacked = !tall && ox > 0 && -oy < h * 0.8;
      const columns = tall && oy > 0 && -ox < w * 0.8;
      if (stacked || columns) up[root(i)] = root(j);
    }
  }
  const groups = new Map<number, Line[]>();
  lines.forEach((l, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), l]));
  return [...groups.values()].map((g) => {
    const tall = g.every((l) => l.bbox[3] - l.bbox[1] > (l.bbox[2] - l.bbox[0]) * 1.5);
    // upright Japanese columns go right to left; other lines top to bottom
    g.sort((a, b) => (tall ? b.bbox[0] - a.bbox[0] : a.bbox[1] - b.bbox[1]));
    return {
      bbox: [Math.min(...g.map((l) => l.bbox[0])), Math.min(...g.map((l) => l.bbox[1])), Math.max(...g.map((l) => l.bbox[2])), Math.max(...g.map((l) => l.bbox[3]))],
      text: g.map((l) => l.text).join(tall ? "" : " "),
    };
  });
}

/** Reads a picture with the model: where its text is (the model's own grounding: asked together with the translation
 * its boxes drift), then the translation of what was found, with the story's names and what was said before. */
async function readPicture(data: string, host: string): Promise<Block[]> {
  const p = aiPrefs();
  const lang = LANG_EN[p.to] ?? p.to;
  const seen = await chat(
    [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: data } },
          {
            type: "text",
            text:
              "Find every piece of text in this comic page: speech bubbles, narration boxes, signs and sound effects, in any language. " +
              'Answer with ONLY JSON: [{"bbox_2d": [x1, y1, x2, y2], "text": "..."}], one entry per line of text.',
          },
        ],
      },
    ],
    { fast: true, temperature: 0.1, max: 3000 },
  );
  const lines = linesOf(seen.content);
  // an answer with no list at all is not "no text here": the model did not read the picture (it cannot see, or it
  // spent its answer thinking); said, so it is not taken for a page without words
  if (!lines.length && !/\[\s*\]|bbox/.test(seen.content)) {
    const said = seen.content.replace(/\s+/g, " ").trim();
    throw new Error(said ? tt("br.tr.noList", { a: said.length > 90 ? `${said.slice(0, 87)}…` : said }) : tt("br.tr.empty"));
  }
  const blocks = blocksOf(lines);
  if (!blocks.length) return [];
  const story = storyOf(host);
  const names = Object.entries(story.names);
  const sys =
    `You translate a comic (manga, manhwa) into ${lang}. You get the text blocks of one page, numbered, in reading order. ` +
    `Answer with ONLY JSON: {"tr":{"1":"…"},"sfx":[numbers of the sound effects],"names":[{"src":"a name as written","tr":"the name in ${lang}"}]}. ` +
    `The translation: natural, short spoken ${lang} that fits a bubble; keep each character's voice; sound effects briefly. ` +
    `Use the same names every time` +
    (names.length ? `; known names: ${names.map(([a, b]) => `${a} = ${b}`).join("; ")}` : "") +
    `. List in "names" the names of people and places you meet.`;
  const ctx = story.lines.length ? `What was said on the pages before this one:\n${story.lines.slice(-20).join("\n")}\n\n` : "";
  const list: Record<string, string> = {};
  blocks.forEach((b, i) => (list[String(i + 1)] = b.text ?? ""));
  const a = await chat(
    [
      { role: "system", content: sys },
      { role: "user", content: `${ctx}This page:\n${JSON.stringify(list, null, 1)}` },
    ],
    { fast: true, temperature: 0.2, max: 3000 },
  );
  const got = parseJson<{ tr?: Record<string, string>; sfx?: (number | string)[]; names?: { src: string; tr?: string }[] }>(a.content);
  const sfx = new Set((got?.sfx ?? []).map(String));
  blocks.forEach((b, i) => {
    b.ru = got?.tr?.[String(i + 1)];
    if (sfx.has(String(i + 1))) b.kind = "sfx";
  });
  // what the page said goes to the next page's context; new names are kept (a name set by hand stays)
  const s = storyOf(host);
  for (const n of got?.names ?? []) if (n?.src && n.tr && !s.names[n.src]) s.names[n.src] = n.tr;
  for (const b of blocks) if (b.text && b.ru && b.kind !== "sfx") s.lines.push(`${b.text} → ${b.ru}`);
  setStory(host, s);
  return blocks.filter((b) => b.ru);
}

const FONT = `700 {size}px "Comic Sans MS", "Segoe UI", sans-serif`;
interface PicJob {
  stop: boolean;
  url: string;
  host: string;
}
/** what each picture (by its address) was read and translated to: a picture seen again (scrolled back to, drawn anew
 *  by the site, the page opened again) is painted from here without asking the model; the last ones only */
const readBefore = new Map<string, Block[]>();
function remember(src: string, blocks: Block[]) {
  readBefore.delete(src);
  readBefore.set(src, blocks);
  if (readBefore.size > 400) readBefore.delete(readBefore.keys().next().value!);
}
const picJobs = new Map<number, PicJob>();
export const translatingImages = (id: number) => picJobs.has(id);
export function stopImages(id: number) {
  const j = picJobs.get(id);
  if (j) j.stop = true;
  picJobs.delete(id);
  changed();
}

async function onePicture(id: number, info: PicInfo, host: string, page: string): Promise<boolean> {
  let data = await inPage<string | null>(id, `L.imageData(${info.k}, 1600)`).catch(() => null);
  // the page may not read a picture from another site (webtoons.com's are on pstatic.net): the program fetches it
  // the way the page did, with the page as the referer
  if (!data && /^https?:/.test(info.src)) {
    const got = await invoke<string>("fetch_image", { url: info.src, referer: page }).catch(() => null);
    if (got) data = await inPage<string | null>(id, `L.shrink(${JSON.stringify(got)}, 1600)`).catch(() => null);
  }
  if (!data) {
    // else what shows on screen (without our own layer), when it is all in sight
    if (info.vis < 0.9) return false;
    await inPage(id, "L.showImages(false)").catch(() => {});
    try {
      const scale = Math.min(2, Math.max(1, 1400 / Math.max(info.w, info.h)));
      data = `data:image/jpeg;base64,${await invoke<string>("browser_clip", { id, x: info.x, y: info.y, w: info.w, h: info.h, scale })}`;
    } finally {
      await inPage(id, "L.showImages(true)").catch(() => {});
    }
  }
  const known = info.src && !info.src.startsWith("data:") ? readBefore.get(info.src) : undefined;
  const blocks = known ?? (await readPicture(data, host));
  if (info.src && !info.src.startsWith("data:")) remember(info.src, blocks);
  if (!blocks.length) return true;
  await inPage(id, `L.paint(${info.k}, ${JSON.stringify(data)}, ${JSON.stringify(blocks)}, ${JSON.stringify(FONT)})`);
  return true;
}

/** Translates the pictures in sight, and the next ones as they come in sight, until stopped or another page. */
export async function translateImages(id: number, url: string) {
  if (picJobs.has(id)) return;
  const host = hostOf(url);
  const job: PicJob = { stop: false, url, host };
  picJobs.set(id, job);
  changed();
  // a picture is tried once for its element and address (a site may put another picture in the same element)
  const tried = new Set<string>();
  let told = false;
  let started = false;
  let unread = false;
  let lost = 0;
  let failed = 0;
  let warned = false;
  try {
    while (!job.stop) {
      let list: PicInfo[];
      try {
        list = await inPage<PicInfo[]>(id, "L.images(250)");
        lost = 0;
      } catch {
        // the page is between two documents (the next chapter loading): it is asked again for a while
        if (++lost > 30) break;
        await sleep(1000);
        continue;
      }
      const fresh = list.filter((x) => !x.done && !tried.has(`${x.k} ${x.src}`));
      // the ones in sight first, the most shown first; then the next ones below the screen, nearest first
      const next = fresh.filter((x) => x.vis > 0.25).sort((a, b) => b.vis - a.vis || a.y - b.y)[0] ?? fresh.filter((x) => x.ahead).sort((a, b) => a.y - b.y)[0];
      if (!next) {
        if (!told && !list.length) {
          told = true;
          toast(tt("br.tr.noPics"));
        }
        await sleep(900);
        continue;
      }
      tried.add(`${next.k} ${next.src}`);
      if (!started) {
        started = true;
        toast(tt("br.tr.reading"));
      }
      try {
        if (!(await onePicture(id, next, host, job.url)) && !unread) {
          unread = true;
          toast(tt("br.tr.unread"), "error");
        }
        failed = 0;
      } catch (e) {
        // one picture the model could not read does not stop the rest; three in a row do (the server is down)
        if (job.stop) break;
        if (!failed && !warned) {
          warned = true;
          toast(tt("br.tr.failed", { e: String(e instanceof Error ? e.message : e) }), "error");
        }
        if (++failed >= 3) {
          toast(tt("br.tr.failed", { e: String(e) }), "error");
          break;
        }
      }
    }
  } finally {
    if (picJobs.get(id) === job) picJobs.delete(id);
    changed();
  }
}

/** The one picture the person right-clicked (`x, y` from the page's menu, in screen pixels of the page). */
export async function translateImageAt(id: number, url: string, x: number, y: number) {
  const k = await inPage<number>(id, `L.imageAt(${x} / devicePixelRatio, ${y} / devicePixelRatio)`).catch(() => -1);
  if (k < 0) return void toast(tt("br.tr.noPic"), "error");
  const list = await inPage<PicInfo[]>(id, "L.images(1)").catch(() => [] as PicInfo[]);
  const info = list.find((p) => p.k === k);
  if (!info) return void toast(tt("br.tr.noPic"), "error");
  toast(tt("br.tr.reading"));
  try {
    if (!(await onePicture(id, info, hostOf(url), url))) toast(tt("br.tr.unread"), "error");
  } catch (e) {
    toast(tt("br.tr.failed", { e: String(e) }), "error");
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
