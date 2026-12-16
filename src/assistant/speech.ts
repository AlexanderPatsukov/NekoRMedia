// The Assistant's answers read aloud with Windows' own voices, through the Web Speech API of the app's WebView2
// (Microsoft Irina, Pavel, David… and the voices the person adds in Windows' speech settings). The voices on the
// computer speak without the internet; a voice the list marks as online (Edge's "Natural" ones, when there are any)
// sends the text to Microsoft to be spoken, and the settings say so next to it.
import { asstPrefs } from "./prefs";

const synth = (): SpeechSynthesis | null => (typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null);

/** The voices there are (they come a moment after the page starts). */
export async function voices(): Promise<SpeechSynthesisVoice[]> {
  const s = synth();
  if (!s) return [];
  let v = s.getVoices();
  if (v.length) return v;
  await new Promise<void>((ok) => {
    const done = () => ok();
    s.addEventListener("voiceschanged", done, { once: true });
    window.setTimeout(done, 1500);
  });
  v = s.getVoices();
  return v;
}

/** What is read: the words, without the marks of formatting, links' addresses, code and emoji. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm, "")
    .replace(/[*_~|]+/g, "")
    .replace(/\p{Extended_Pictographic}️?/gu, "")
    .replace(/\s*\n+\s*/g, ". ")
    .replace(/([.!?…])\s*\.\s/g, "$1 ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Pieces of at most a couple of sentences (a long one in one piece stops half way in Chromium). */
export function pieces(text: string, max = 220): string[] {
  const out: string[] = [];
  let cur = "";
  for (const part of text.match(/[^.!?…;]+[.!?…;]*\s*/g) ?? []) {
    if (cur && (cur + part).length > max) {
      out.push(cur.trim());
      cur = "";
    }
    if (part.length > max) {
      for (const w of part.split(/(?<=,)\s+|\s+/)) {
        if (cur && (cur + w).length + 1 > max) {
          out.push(cur.trim());
          cur = "";
        }
        cur += `${w} `;
      }
    } else cur += part;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** The voice to speak in: the chosen one, else one of the computer's own for the text's language. */
async function voiceFor(text: string): Promise<SpeechSynthesisVoice | null> {
  const all = await voices();
  const want = asstPrefs().speakVoice;
  const chosen = want && all.find((v) => v.voiceURI === want);
  if (chosen) return chosen;
  const lang = /[а-яё]/i.test(text) ? (/[іїєґ]/i.test(text) ? "uk" : "ru") : "en";
  const fits = all.filter((v) => v.lang.toLowerCase().startsWith(lang));
  return fits.find((v) => v.localService) ?? fits[0] ?? all.find((v) => v.default) ?? null;
}

/** Reads a text aloud (what was being read stops). */
export async function speak(text: string, o: { voice?: string; rate?: number } = {}) {
  const s = synth();
  const words = speakable(text);
  if (!s || !words) return;
  s.cancel();
  const all = await voices();
  const v = (o.voice !== undefined ? all.find((x) => x.voiceURI === o.voice) : null) ?? (await voiceFor(words));
  const rate = o.rate ?? asstPrefs().speakRate;
  for (const p of pieces(words)) {
    const u = new SpeechSynthesisUtterance(p);
    if (v) {
      u.voice = v;
      u.lang = v.lang;
    }
    u.rate = rate;
    s.speak(u);
  }
}

/** Stops reading (a new request, the talk key, the stop button). */
export function hush() {
  synth()?.cancel();
}

/** An answer of the Assistant, read aloud if the settings say so: all of them, or those to a spoken request. */
export function readAnswer(text: string, spoken: boolean) {
  const m = asstPrefs().speak;
  if (m === "always" || (m === "voice" && spoken)) void speak(text);
}
