// An amount in words, as invoices and acts write it: «Одна тисяча двісті гривень 50 копійок».

type Lang = "uk" | "ru";
type Forms = [string, string, string]; // one, few (2–4), many
interface Unit {
  fem: boolean;
  forms: Forms;
}
const W: Record<Lang, { zero: string; minus: string; ones: string[]; onesF: string[]; teens: string[]; tens: string[]; hundreds: string[]; scales: Unit[] }> = {
  uk: {
    zero: "нуль",
    minus: "мінус",
    ones: ["", "один", "два", "три", "чотири", "п'ять", "шість", "сім", "вісім", "дев'ять"],
    onesF: ["", "одна", "дві"],
    teens: ["десять", "одинадцять", "дванадцять", "тринадцять", "чотирнадцять", "п'ятнадцять", "шістнадцять", "сімнадцять", "вісімнадцять", "дев'ятнадцять"],
    tens: ["", "", "двадцять", "тридцять", "сорок", "п'ятдесят", "шістдесят", "сімдесят", "вісімдесят", "дев'яносто"],
    hundreds: ["", "сто", "двісті", "триста", "чотириста", "п'ятсот", "шістсот", "сімсот", "вісімсот", "дев'ятсот"],
    scales: [
      { fem: true, forms: ["тисяча", "тисячі", "тисяч"] },
      { fem: false, forms: ["мільйон", "мільйони", "мільйонів"] },
      { fem: false, forms: ["мільярд", "мільярди", "мільярдів"] },
      { fem: false, forms: ["трильйон", "трильйони", "трильйонів"] },
    ],
  },
  ru: {
    zero: "ноль",
    minus: "минус",
    ones: ["", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"],
    onesF: ["", "одна", "две"],
    teens: ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать", "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"],
    tens: ["", "", "двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят", "семьдесят", "восемьдесят", "девяносто"],
    hundreds: ["", "сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот", "семьсот", "восемьсот", "девятьсот"],
    scales: [
      { fem: true, forms: ["тысяча", "тысячи", "тысяч"] },
      { fem: false, forms: ["миллион", "миллиона", "миллионов"] },
      { fem: false, forms: ["миллиард", "миллиарда", "миллиардов"] },
      { fem: false, forms: ["триллион", "триллиона", "триллионов"] },
    ],
  },
};

const CUR: Record<string, Record<Lang, { main: Unit; sub: Unit }>> = {
  UAH: {
    uk: { main: { fem: true, forms: ["гривня", "гривні", "гривень"] }, sub: { fem: true, forms: ["копійка", "копійки", "копійок"] } },
    ru: { main: { fem: true, forms: ["гривна", "гривны", "гривен"] }, sub: { fem: true, forms: ["копейка", "копейки", "копеек"] } },
  },
  USD: {
    uk: { main: { fem: false, forms: ["долар США", "долари США", "доларів США"] }, sub: { fem: false, forms: ["цент", "центи", "центів"] } },
    ru: { main: { fem: false, forms: ["доллар США", "доллара США", "долларов США"] }, sub: { fem: false, forms: ["цент", "цента", "центов"] } },
  },
  EUR: {
    uk: { main: { fem: false, forms: ["євро", "євро", "євро"] }, sub: { fem: false, forms: ["цент", "центи", "центів"] } },
    ru: { main: { fem: false, forms: ["евро", "евро", "евро"] }, sub: { fem: false, forms: ["цент", "цента", "центов"] } },
  },
  RUB: {
    uk: { main: { fem: false, forms: ["рубль", "рублі", "рублів"] }, sub: { fem: true, forms: ["копійка", "копійки", "копійок"] } },
    ru: { main: { fem: false, forms: ["рубль", "рубля", "рублей"] }, sub: { fem: true, forms: ["копейка", "копейки", "копеек"] } },
  },
};

/** which of the three noun forms a count takes */
export function plural(n: number, f: Forms): string {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a >= 11 && a <= 14) return f[2];
  if (b === 1) return f[0];
  if (b >= 2 && b <= 4) return f[1];
  return f[2];
}

function triple(n: number, fem: boolean, w: (typeof W)[Lang]): string[] {
  const out: string[] = [];
  const hd = Math.floor(n / 100), rest = n % 100;
  if (hd) out.push(w.hundreds[hd]);
  if (rest >= 10 && rest < 20) out.push(w.teens[rest - 10]);
  else {
    const t = Math.floor(rest / 10), o = rest % 10;
    if (t) out.push(w.tens[t]);
    if (o) out.push(fem && o <= 2 ? w.onesF[o] : w.ones[o]);
  }
  return out;
}

/** a whole number in words; `fem` for a feminine noun after it (одна гривня, дві тисячі) */
export function intWords(n: number, lang: Lang = "uk", fem = false): string {
  const w = W[lang];
  n = Math.floor(Math.abs(n));
  if (n === 0) return w.zero;
  const groups: number[] = [];
  while (n > 0) {
    groups.push(n % 1000);
    n = Math.floor(n / 1000);
  }
  const out: string[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (!g) continue;
    if (i === 0) out.push(...triple(g, fem, w));
    else {
      const sc = w.scales[i - 1];
      if (!sc) throw new Error("too large");
      out.push(...triple(g, sc.fem, w), plural(g, sc.forms));
    }
  }
  return out.join(" ");
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * An amount in words with its currency, the small units in digits: «Двісті гривень 05 копійок».
 * `currency` "" gives the whole number in words alone.
 */
export function amountWords(v: number, lang: Lang = "uk", currency = "UAH"): string {
  const neg = v < 0;
  const cents = Math.round(Math.abs(v) * 100);
  const whole = Math.floor(cents / 100), sub = cents % 100;
  const c = CUR[currency.toUpperCase()]?.[lang];
  let s: string;
  if (!c) s = intWords(whole, lang);
  else s = `${intWords(whole, lang, c.main.fem)} ${plural(whole, c.main.forms)} ${String(sub).padStart(2, "0")} ${plural(sub, c.sub.forms)}`;
  return cap(neg ? `${W[lang].minus} ${s}` : s);
}
