// YouTube beyond its player box: the embedded player worked through its postMessage interface (play, pause, seek,
// and where it is), so the desktop widget can show and work a video watched in "From the web"; and a video's
// details (views, likes, the description, top comments) from yt-dlp. The parsing is pure (tests); YtLink is the
// small piece that talks to one iframe.

// ------------------------------------------------------------ the embedded player

/** What the embedded player last told: seconds, and its state (-1 not started, 0 ended, 1 playing, 2 paused,
 *  3 buffering, 5 cued). */
export interface YtInfo {
  t: number;
  dur: number;
  state: number;
}

/** The embed address with the scripting interface on (and anything more, such as mute=1). */
export function jsApiUrl(embed: string, origin: string, extra: Record<string, string | number> = {}): string {
  if (!/^https:\/\/www\.youtube(-nocookie)?\.com\/embed\//.test(embed)) return embed;
  const u = new URL(embed);
  u.searchParams.set("enablejsapi", "1");
  if (/^https?:\/\//.test(origin)) u.searchParams.set("origin", origin);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));
  return u.toString();
}

/** A message from the player as what changed (null: not the player's, or nothing we use). */
export function parseYtMessage(data: unknown): Partial<YtInfo> | null {
  let m: any = data;
  if (typeof data === "string") {
    try {
      m = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!m || typeof m !== "object") return null;
  if (m.event === "onStateChange" && typeof m.info === "number") return { state: m.info };
  if ((m.event === "infoDelivery" || m.event === "initialDelivery") && m.info && typeof m.info === "object") {
    const out: Partial<YtInfo> = {};
    if (typeof m.info.currentTime === "number") out.t = m.info.currentTime;
    if (typeof m.info.duration === "number" && m.info.duration > 0) out.dur = m.info.duration;
    if (typeof m.info.playerState === "number") out.state = m.info.playerState;
    return Object.keys(out).length ? out : null;
  }
  if (m.event === "onReady") return {};
  return null;
}

/** The text sent to the player for a command. */
export const ytCommand = (func: string, args: unknown[] = []) => JSON.stringify({ event: "command", func, args, id: 1, channel: "widget" });

const YT_ORIGIN = /^https:\/\/www\.youtube(-nocookie)?\.com$/;

/** One embedded player: asks it to report, keeps what it says, and sends it commands. */
export class YtLink {
  info: YtInfo = { t: 0, dur: 0, state: -1 };
  /** when the time was last told (performance.now()): it moves on by the clock between messages */
  private at = 0;
  private timer = 0;
  private heard = false;
  private readonly onMsg = (e: MessageEvent) => {
    if (e.source !== this.frame.contentWindow || !YT_ORIGIN.test(e.origin)) return;
    const p = parseYtMessage(e.data);
    if (!p) return;
    this.heard = true;
    if (p.t !== undefined) this.at = performance.now();
    Object.assign(this.info, p);
    this.onChange?.(this.info);
  };

  constructor(
    readonly frame: HTMLIFrameElement,
    private readonly onChange?: (i: YtInfo) => void,
  ) {
    window.addEventListener("message", this.onMsg);
    // the player answers only once it is told someone listens; told again until it does (it may still be loading)
    const hello = () => this.post(JSON.stringify({ event: "listening", id: 1, channel: "widget" }));
    frame.addEventListener("load", hello);
    let n = 0;
    this.timer = window.setInterval(() => {
      if (this.heard || ++n > 40) window.clearInterval(this.timer);
      else hello();
    }, 500);
  }

  private post(text: string) {
    try {
      this.frame.contentWindow?.postMessage(text, "*");
    } catch {
      /* gone */
    }
  }

  get playing() {
    return this.info.state === 1 || this.info.state === 3;
  }

  /** where it is now: the last told time moved on while it plays */
  time(): number {
    const t = this.info.t + (this.info.state === 1 && this.at ? (performance.now() - this.at) / 1000 : 0);
    return this.info.dur ? Math.min(this.info.dur, t) : t;
  }

  play() {
    this.post(ytCommand("playVideo"));
  }
  pause() {
    this.post(ytCommand("pauseVideo"));
  }
  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }
  seek(t: number) {
    this.info.t = t;
    this.at = performance.now();
    this.post(ytCommand("seekTo", [t, true]));
  }
  mute() {
    this.post(ytCommand("mute"));
  }
  /** the player's own volume (0..1; 0 mutes it) */
  volume(v: number) {
    if (v <= 0) return this.mute();
    this.post(ytCommand("unMute"));
    this.post(ytCommand("setVolume", [Math.round(Math.min(1, v) * 100)]));
  }

  dispose() {
    window.clearInterval(this.timer);
    window.removeEventListener("message", this.onMsg);
  }
}

// ------------------------------------------------------------ a video's details

/** yt-dlp for one video's details; with `comments`, the top ones too (no replies: quicker). */
export const ytDetailArgs = (url: string, comments: boolean, max = 60) => [
  "-J",
  "--no-playlist",
  "--skip-download",
  "--ignore-no-formats-error",
  "--no-warnings",
  "--encoding",
  "utf-8",
  ...(comments ? ["--write-comments", "--extractor-args", `youtube:max_comments=${max},${max},0,0;comment_sort=top`] : []),
  "--",
  url,
];

export interface YtComment {
  author: string;
  text: string;
  likes?: number;
  /** seconds since 1970 */
  time?: number;
  avatar?: string;
  pinned: boolean;
  /** marked with a heart by the channel */
  hearted: boolean;
  /** written by the channel itself */
  byOwner: boolean;
}

export interface YtDetails {
  title: string;
  channel: string;
  subs?: number;
  views?: number;
  likes?: number;
  commentCount?: number;
  /** "YYYY-MM-DD" */
  date?: string;
  description: string;
  /** undefined: not asked for; [] none (or closed) */
  comments?: YtComment[];
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** yt-dlp's -J answer for one video as its details. */
export function parseYtDetails(j: any): YtDetails {
  const d = str(j?.upload_date);
  const out: YtDetails = {
    title: str(j?.title),
    channel: str(j?.channel) || str(j?.uploader),
    subs: num(j?.channel_follower_count),
    views: num(j?.view_count),
    likes: num(j?.like_count),
    commentCount: num(j?.comment_count),
    date: /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : undefined,
    description: str(j?.description).replace(/\r\n?/g, "\n").trim(),
  };
  if (Array.isArray(j?.comments)) {
    const list: YtComment[] = j.comments
      .filter((c: any) => c && typeof c === "object" && (c.parent === undefined || c.parent === "root") && str(c.text).trim())
      .map((c: any) => ({
        author: str(c.author) || "?",
        text: str(c.text).replace(/\r\n?/g, "\n").trim(),
        likes: num(c.like_count),
        time: num(c.timestamp),
        avatar: /^https:\/\//.test(str(c.author_thumbnail)) ? str(c.author_thumbnail) : undefined,
        pinned: !!c.is_pinned,
        hearted: !!c.is_favorited,
        byOwner: !!c.author_is_uploader,
      }));
    // the pinned one first, the rest as YouTube gave them (top first)
    out.comments = [...list.filter((c) => c.pinned), ...list.filter((c) => !c.pinned)];
  }
  return out;
}

/** 1234 → "1.2K" / "1,2 тыс." (short, in the language shown). */
export function fmtCount(n: number, lang: string): string {
  try {
    // one decimal while the shown number is below 10 (1.5B, 9.9K), none above (15K, 155M)
    const shown = n < 1000 ? n : n / 1000 ** Math.floor(Math.log10(n) / 3);
    return new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: shown < 10 ? 1 : 0 }).format(n);
  } catch {
    return String(n);
  }
}

/** "3 days ago" in the language shown, from seconds since 1970. */
export function fmtAgo(sec: number, lang: string, now = Date.now()): string {
  const s = Math.round(now / 1000 - sec);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 365 * 86400],
    ["month", 30 * 86400],
    ["week", 7 * 86400],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  for (const [unit, len] of steps) if (Math.abs(s) >= len) return rtf.format(-Math.floor(s / len), unit);
  return rtf.format(0, "minute");
}

/** A description or a comment cut into text, times ("1:23", "1:02:03": seek there) and web addresses. */
export type TextPart = { text: string } | { time: number; text: string } | { url: string; text: string };

export function splitText(s: string): TextPart[] {
  const out: TextPart[] = [];
  const re = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])|(?<![\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/g;
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    if (m[1]) out.push({ url: m[1], text: m[1] });
    else {
      const p = m[2].split(":").map(Number);
      const t = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
      if (p[p.length - 1] < 60 && (p.length < 3 || p[1] < 60)) out.push({ time: t, text: m[2] });
      else out.push({ text: m[2] });
    }
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last) });
  return out;
}
