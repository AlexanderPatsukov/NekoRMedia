// Twitch chat moving the avatar: viewers type a command (!wave, !heart, !joy…) and it waves, makes a heart, smiles; a
// subscription, a gift, a raid or bits make a heart with a smile. Read anonymously (Twitch lets anyone read a
// channel's chat without logging in), so nothing is asked of the streamer but the channel's name; nothing is sent.
import type { Emo } from "./solve";
import type { Emote } from "./acts";

export interface ChatAct {
  emo?: Emo;
  emote?: Emote;
  /** who did it and what (for the panel's line) */
  who: string;
  what: string;
}

/** The commands, in English and Russian. */
export const CHAT_CMDS: Record<string, { emo?: Emo; emote?: Emote }> = {
  joy: { emo: "happy" },
  happy: { emo: "happy" },
  smile: { emo: "happy" },
  радость: { emo: "happy" },
  улыбка: { emo: "happy" },
  angry: { emo: "angry" },
  злость: { emo: "angry" },
  sad: { emo: "sad" },
  грусть: { emo: "sad" },
  wow: { emo: "surprised" },
  surprised: { emo: "surprised" },
  вау: { emo: "surprised" },
  удивление: { emo: "surprised" },
  calm: { emo: "relaxed" },
  спокойствие: { emo: "relaxed" },
  wave: { emote: "wave" },
  hi: { emote: "wave" },
  hello: { emote: "wave" },
  привет: { emote: "wave" },
  bow: { emote: "bow" },
  поклон: { emote: "bow" },
  heart: { emote: "heart", emo: "happy" },
  love: { emote: "heart", emo: "happy" },
  сердце: { emote: "heart", emo: "happy" },
  nod: { emote: "nod" },
  yes: { emote: "nod" },
  да: { emote: "nod" },
  shake: { emote: "shake" },
  no: { emote: "shake" },
  нет: { emote: "shake" },
};

export interface IrcLine {
  tags: Record<string, string>;
  /** the sender's login */
  user: string;
  command: string;
  channel: string;
  text: string;
}

/** One line of Twitch's IRC (with tags), or null. */
export function parseIrc(line: string): IrcLine | null {
  let rest = line.replace(/\r?\n$/, "");
  if (!rest) return null;
  const tags: Record<string, string> = {};
  if (rest.startsWith("@")) {
    const sp = rest.indexOf(" ");
    if (sp < 0) return null;
    for (const kv of rest.slice(1, sp).split(";")) {
      const i = kv.indexOf("=");
      tags[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? "" : kv.slice(i + 1).replace(/\\s/g, " ").replace(/\\:/g, ";").replace(/\\\\/g, "\\");
    }
    rest = rest.slice(sp + 1);
  }
  let user = "";
  if (rest.startsWith(":")) {
    const sp = rest.indexOf(" ");
    if (sp < 0) return null;
    const prefix = rest.slice(1, sp);
    user = prefix.includes("!") ? prefix.slice(0, prefix.indexOf("!")) : "";
    rest = rest.slice(sp + 1);
  }
  const ti = rest.indexOf(" :");
  const text = ti >= 0 ? rest.slice(ti + 2) : "";
  const parts = (ti >= 0 ? rest.slice(0, ti) : rest).split(" ").filter(Boolean);
  const command = parts[0] ?? "";
  const channel = (parts[1] ?? "").replace(/^#/, "");
  return { tags, user, command, channel, text };
}

/** What a line asks of the avatar (a command, a subscription, bits), or null. */
export function actOf(m: IrcLine): ChatAct | null {
  const who = m.tags["display-name"] || m.user || "?";
  if (m.command === "USERNOTICE") {
    const id = m.tags["msg-id"] ?? "";
    if (/^(sub|resub|subgift|submysterygift|anonsubgift|raid|giftpaidupgrade)$/.test(id)) {
      return { emote: "heart", emo: "happy", who: m.tags["msg-param-displayName"] || who, what: id };
    }
    return null;
  }
  if (m.command !== "PRIVMSG") return null;
  if (Number(m.tags.bits) > 0) return { emote: "heart", emo: "happy", who, what: `bits ${m.tags.bits}` };
  const cmd = /^[!！]\s*([\p{L}]+)/u.exec(m.text.trim());
  const a = cmd && CHAT_CMDS[cmd[1].toLowerCase()];
  return a ? { ...a, who, what: `!${cmd![1].toLowerCase()}` } : null;
}

/** Lets one act through now and then: the same one at most every `same` seconds, any at most every `any`. */
export class Cooldown {
  private last = new Map<string, number>();
  private any = -Infinity;
  constructor(
    public same = 8,
    public gap = 2,
  ) {}
  pass(key: string, now: number): boolean {
    if (now - this.any < this.gap || now - (this.last.get(key) ?? -Infinity) < this.same) return false;
    this.any = now;
    this.last.set(key, now);
    return true;
  }
}

export type ChatState = "off" | "connecting" | "on" | "error";

/** A channel's chat, read anonymously over Twitch's WebSocket; joins again after a drop. */
export class TwitchChat {
  private ws: WebSocket | null = null;
  private channel = "";
  private retry = 0;
  private timer = 0;
  state: ChatState = "off";
  private cool = new Cooldown();

  constructor(
    private onAct: (a: ChatAct) => void,
    private onState: (s: ChatState) => void = () => {},
  ) {}

  /** Reads `channel`'s chat ("" stops). */
  connect(channel: string) {
    channel = channel.trim().toLowerCase().replace(/^.*twitch\.tv\//, "").replace(/^#/, "").replace(/[^a-z0-9_]/g, "");
    if (channel === this.channel && this.ws) return;
    this.close();
    this.channel = channel;
    if (channel) this.open();
  }

  close() {
    clearTimeout(this.timer);
    this.channel = "";
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.set("off");
  }

  private set(s: ChatState) {
    if (this.state !== s) {
      this.state = s;
      this.onState(s);
    }
  }

  private open() {
    this.set("connecting");
    const ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    this.ws = ws;
    ws.onopen = () => {
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      ws.send("PASS SCHMOOPIIE");
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
      ws.send(`JOIN #${this.channel}`);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split("\r\n")) {
        if (line.startsWith("PING")) {
          ws.send(line.replace("PING", "PONG"));
          continue;
        }
        const m = parseIrc(line);
        if (!m) continue;
        if (m.command === "JOIN" || m.command === "ROOMSTATE") {
          this.retry = 0;
          this.set("on");
        }
        const a = actOf(m);
        if (a && this.cool.pass(a.what, performance.now() / 1000)) this.onAct(a);
      }
    };
    ws.onerror = () => this.set("error");
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.set("error");
      // again after a while (longer each time, up to a minute)
      const ch = this.channel;
      this.timer = window.setTimeout(() => ch === this.channel && ch && this.open(), Math.min(60000, 3000 * 2 ** this.retry++));
    };
  }
}
