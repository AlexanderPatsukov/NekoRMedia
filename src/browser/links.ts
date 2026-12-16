// The Browser and the app's other programs: a page's video to the Downloader, a picture to Paint, a screenshot of the
// page into the video project or a file.
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../backend";
import { invoke } from "../applog";
import { grabDrop } from "../grab/panel";
import { goToWorkspace, placeOnTimeline } from "../grab/toproject";
import { t, type I18nKey } from "../i18n";
import { paintDrop } from "../paint/editor";
import { toast } from "../ui";
import * as B from "./store";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

/** sites the Downloader (yt-dlp) finds video on; the address bar offers "⬇ video" there */
const VIDEO_SITES = [
  "youtube.com",
  "youtu.be",
  "twitch.tv",
  "vk.com",
  "vk.ru",
  "vkvideo.ru",
  "x.com",
  "twitter.com",
  "tiktok.com",
  "instagram.com",
  "facebook.com",
  "fb.watch",
  "vimeo.com",
  "dailymotion.com",
  "rutube.ru",
  "ok.ru",
  "dzen.ru",
  "reddit.com",
  "kick.com",
  "bilibili.com",
  "nicovideo.jp",
  "coub.com",
  "streamable.com",
  "soundcloud.com",
  "bandcamp.com",
];

/** a page on a video site past its front page (the front page itself has no one video) */
export function videoPage(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, "");
  if (!VIDEO_SITES.some((s) => host === s || host.endsWith(`.${s}`))) return false;
  return u.pathname.length > 1 || u.search.length > 1;
}

/** the Downloader opens with the address and looks for what it can download */
export function grabVideo(url: string) {
  goToWorkspace("grab");
  grabDrop(url);
}

/** a picture on a page: downloaded to a temporary folder and opened in Paint as a dropped file is */
export async function paintImage(url: string, page: string) {
  try {
    const path = await invoke<string>("browser_fetch_image", { url, referer: page || null });
    goToWorkspace("paint");
    await paintDrop([path]);
  } catch (e) {
    toast(tt("br.toPaintFailed", { e: String(e) }), "error");
  }
}

/** A screenshot's file name: the page's title and the time. */
function shotName(title: string, url: string) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {}
  const base = (title || host || "page").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "page";
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${base} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.png`;
}

/** A PNG of the tab's page as base64: what shows, or the whole page as one long picture. */
export function shotData(id: number, full: boolean) {
  return invoke<string>("browser_shot", { id, full });
}

/** A screenshot into the video project, on the timeline at the playhead (saved in the downloads folder first). */
export async function shotToEdit(tab: { id: number; title: string; url: string }, full: boolean) {
  try {
    const data = await shotData(tab.id, full);
    const path = await invoke<string>("browser_save_png", { data, path: null, name: shotName(tab.title, tab.url), dir: B.prefs().dlDir || null });
    if (!(await placeOnTimeline([path]))) throw new Error(tt("br.shotNotPlaced"));
    toast(tt("br.shotPlaced"), "info");
  } catch (e) {
    toast(tt("br.shotFailed", { e: String(e) }), "error");
  }
}

/** A screenshot saved where the person picks. */
export async function saveShot(tab: { id: number; title: string; url: string }, full: boolean) {
  const name = shotName(tab.title, tab.url);
  const path = await save({ defaultPath: name, filters: [{ name: "PNG", extensions: ["png"] }] });
  if (!path) return;
  try {
    const data = await shotData(tab.id, full);
    const to = await invoke<string>("browser_save_png", { data, path, name: null, dir: null });
    toast(tt("br.shotSaved", { name: to.split(/[\\/]/).pop() ?? to }), "info", { label: tt("br.dl.show"), run: () => void api.reveal(to).catch(() => {}) });
  } catch (e) {
    toast(tt("br.shotFailed", { e: String(e) }), "error");
  }
}

/** the words of the app's items in a page's right-click menu (the page's menu is drawn by WebView2) */
export function sendMenuLabels() {
  const labels: Record<string, string> = {
    paintImage: tt("br.cm.paintImage"),
    grabLink: tt("br.cm.grabLink"),
    grabPage: tt("br.cm.grabPage"),
    shotEdit: tt("br.cm.shotEdit"),
    translateSel: tt("br.cm.translateSel"),
    translateImage: tt("br.cm.translateImage"),
    translatePage: tt("br.cm.translatePage"),
  };
  void invoke("browser_menu_labels", { labels }).catch(() => {});
}
