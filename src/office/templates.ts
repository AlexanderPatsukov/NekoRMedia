// Ready forms. Documents follow ДСТУ 4163:2020 (А4; margins 30 left, 10 right, 20 top and bottom; Times New Roman
// 14; the addressee from 90 mm, a signature's name from 125 mm; page numbers from page 2 at the top centre).
// Sheets are the usual accounting pair: an invoice and an act of work done, with totals and the sum in words.
import { Book, type CellStyle } from "./book";
import type { I18nOff } from "./l10n";
import { mm, type PageSetup } from "./docx";

export const DSTU_PAGE: PageSetup = { w: mm(210), h: mm(297), top: mm(20), right: mm(10), bottom: mm(20), left: mm(30), landscape: false };
export const GOST_PAGE: PageSetup = { w: mm(210), h: mm(297), top: mm(20), right: mm(10), bottom: mm(20), left: mm(20), landscape: false };

const r2 = (v: number) => Math.round(v * 100) / 100;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const TEXT_W = 170; // mm between ДСТУ margins
const tabs = (...t: [number, string][]) => ` data-tabs='${JSON.stringify(t.map(([pos, val]) => ({ pos: r2(mm(pos)), val })))}'`;
const T = '<span class="dx-tab">\t</span>';
const P = (text: string, css = "", extra = "") => `<p${extra} style="${css}">${text ? esc(text).replace(/\t/g, T) : "<br>"}</p>`;
const B = (text: string, css = "") => `<p style="${css}"><span style="font-weight:bold">${esc(text)}</span></p>`;
const SMALL = "font-size:12pt";
const BODY = `text-align:justify;text-indent:${r2(mm(10))}pt`;
const ADDR = `margin-left:${r2(mm(90))}pt`;
const empty = P("");
/** ДСТУ: a document's name in capitals, bold, centred */
const title = (t: string) => `<p style="text-align:center;padding-top:12pt;padding-bottom:12pt"><span style="font-weight:bold;letter-spacing:2pt">${esc(t)}</span></p>`;
/** the date, the place and the number on one line */
const dateLine = (place = "м. Київ") => P(`__.__.20__\t${place}\t№ ____`, "", tabs([85, "center"], [TEXT_W, "right"]));
const sign = (post: string, name = "Ім'я ПРІЗВИЩЕ") => P(`${post}\t${name}`, "padding-top:24pt", tabs([125, "left"]));
const org = `<p style="text-align:center"><span style="font-weight:bold">НАЗВА ОРГАНІЗАЦІЇ</span></p>`;

export interface DocTemplate {
  key: I18nOff;
  html: () => string;
}
export const DOC_TEMPLATES: DocTemplate[] = [
  { key: "dx.tpl.blank", html: () => empty },
  {
    key: "dx.tpl.letter",
    html: () =>
      [
        `<p><span style="font-weight:bold">НАЗВА ОРГАНІЗАЦІЇ</span></p>`,
        P("вул. Назва, 1, м. Київ, 01001, тел. (044) 000-00-00,", SMALL),
        P("e-mail: info@example.ua, код згідно з ЄДРПОУ 00000000", SMALL),
        empty,
        P("____________ № ____________", SMALL),
        P("На № ________ від ________", SMALL),
        empty,
        P("Директору", ADDR),
        P("ТОВ «Назва адресата»", ADDR),
        P("Прізвищу Ім'ю По батькові", ADDR),
        empty,
        B("Про що лист"),
        empty,
        P("Текст листа. Абзац починається з відступу 10 мм, рядки вирівняні з обох боків.", BODY),
        empty,
        sign("Директор"),
        empty,
        empty,
        P("Ім'я ПРІЗВИЩЕ виконавця 000 00 00", "font-size:10pt"),
      ].join(""),
  },
  {
    key: "dx.tpl.order",
    html: () =>
      [
        org,
        title("Н А К А З"),
        dateLine(),
        empty,
        B("Про що наказ"),
        empty,
        P("Підстава або мета видання наказу.", BODY),
        empty,
        P("НАКАЗУЮ:"),
        empty,
        P("1. Перший пункт: що зробити, хто відповідає і до якого строку.", BODY),
        P("2. Контроль за виконанням наказу залишаю за собою.", BODY),
        empty,
        sign("Директор"),
      ].join(""),
  },
  {
    key: "dx.tpl.memo",
    html: () =>
      [
        P("Директору", ADDR),
        P("НАЗВА ОРГАНІЗАЦІЇ", ADDR),
        P("Прізвищу І. Б.", ADDR),
        empty,
        P("Назва структурного підрозділу"),
        title("СЛУЖБОВА ЗАПИСКА"),
        P("__.__.20__\t№ ____", "", tabs([TEXT_W, "right"])),
        empty,
        B("Про що записка"),
        empty,
        P("Текст службової записки.", BODY),
        empty,
        sign("Посада"),
      ].join(""),
  },
  {
    key: "dx.tpl.application",
    html: () =>
      [
        P("Директору", ADDR),
        P("НАЗВА ОРГАНІЗАЦІЇ", ADDR),
        P("Прізвищу І. Б.", ADDR),
        P("посада, прізвище, ім'я, по батькові", ADDR),
        P("заявника", ADDR),
        title("ЗАЯВА"),
        P("Прошу ...", BODY),
        empty,
        P("__.__.20__\t__________ Ім'я ПРІЗВИЩЕ", "padding-top:24pt", tabs([95, "left"])),
      ].join(""),
  },
  {
    key: "dx.tpl.act",
    html: () =>
      [
        org,
        title("А К Т"),
        dateLine(),
        empty,
        B("Про що акт"),
        empty,
        P("Підстава: наказ від __.__.20__ № ____.", BODY),
        P("Складено комісією у складі:", BODY),
        P("Голова комісії – посада, Ім'я ПРІЗВИЩЕ;", BODY),
        P("Члени комісії: посада, Ім'я ПРІЗВИЩЕ; посада, Ім'я ПРІЗВИЩЕ.", BODY),
        P("Присутні: посада, Ім'я ПРІЗВИЩЕ.", BODY),
        empty,
        P("Протягом __.__.20__ комісія встановила: ...", BODY),
        empty,
        P("Акт складено у двох примірниках:", BODY),
        P("1-й примірник – ...;", BODY),
        P("2-й примірник – ... .", BODY),
        empty,
        sign("Голова комісії"),
        sign("Члени комісії"),
        P("\tІм'я ПРІЗВИЩЕ", "", tabs([125, "left"])),
      ].join(""),
  },
  {
    key: "dx.tpl.certificate",
    html: () =>
      [
        org,
        title("ДОВІДКА"),
        P("__.__.20__\t№ ____", "", tabs([TEXT_W, "right"])),
        empty,
        P("Видана Прізвищу Імені По батькові в тому, що він (вона) дійсно працює в НАЗВІ ОРГАНІЗАЦІЇ на посаді ... з __.__.20__.", BODY),
        P("Довідка видана для подання за місцем вимоги.", BODY),
        empty,
        sign("Директор"),
      ].join(""),
  },
  {
    key: "dx.tpl.protocol",
    html: () =>
      [
        org,
        title("ПРОТОКОЛ"),
        dateLine(),
        empty,
        B("Засідання ..."),
        empty,
        P("Голова – Ім'я ПРІЗВИЩЕ"),
        P("Секретар – Ім'я ПРІЗВИЩЕ"),
        P("Присутні: Ім'я ПРІЗВИЩЕ, Ім'я ПРІЗВИЩЕ."),
        empty,
        P("ПОРЯДОК ДЕННИЙ:"),
        P("1. Про ... .", BODY),
        empty,
        P("1. СЛУХАЛИ:"),
        P("Ім'я ПРІЗВИЩЕ – короткий зміст доповіді.", BODY),
        P("ВИСТУПИЛИ:"),
        P("Ім'я ПРІЗВИЩЕ – короткий зміст виступу.", BODY),
        P("УХВАЛИЛИ:"),
        P("1.1. ...", BODY),
        empty,
        sign("Голова"),
        sign("Секретар"),
      ].join(""),
  },
];

// ------------------------------------------------------------------ sheets
export interface SheetTemplate {
  key: I18nOff;
  make: (b: Book) => void;
}
function put(b: Book, r: number, c: number, v: string | number | null, st: CellStyle = {}, f?: string) {
  const id = b.styleId(st);
  b.setCell(0, r, c, { v, f, st: id || undefined });
}
const MONEY = "#,##0.00";
const thin = { style: "thin" as const };
const boxed: CellStyle = { bl: thin, br: thin, bt: thin, bb: thin, v: "middle" };

/** an invoice with goods, totals, VAT and the sum in words */
function invoice(b: Book, actTitle: boolean) {
  const s = b.sheets[0];
  s.name = actTitle ? "Акт" : "Рахунок";
  [14, 27, 6, 9, 12, 14].forEach((w, c) => s.colW.set(c, Math.round(w * 7 + 5)));
  const head = (r: number, label: string, value: string) => {
    put(b, r, 0, label, { b: true });
    put(b, r, 1, value);
    s.merges.push({ r0: r, c0: 1, r1: r, c1: 5 });
  };
  head(0, actTitle ? "Виконавець:" : "Постачальник:", "ТОВ «Назва», код ЄДРПОУ 00000000");
  head(1, "", "IBAN UA00 0000 0000 0000 0000 0000 00000 в АТ «Банк»");
  head(2, "", "Адреса, телефон; платник податку на загальних підставах");
  head(3, actTitle ? "Замовник:" : "Покупець:", "ТОВ «Покупець», код ЄДРПОУ 00000000");
  head(4, actTitle ? "Договір:" : "Договір:", "№ ___ від __.__.20__");
  put(b, 6, 0, actTitle ? "АКТ надання послуг № 1 від __.__.20__" : "РАХУНОК НА ОПЛАТУ № 1 від __.__.20__", { b: true, size: 14, h: "center" });
  s.merges.push({ r0: 6, c0: 0, r1: 6, c1: 5 });
  s.rowH.set(6, 28);
  const hdr: CellStyle = { ...boxed, b: true, h: "center", wrap: true, fill: "#F2F2F2" };
  ["№", actTitle ? "Найменування робіт, послуг" : "Найменування товару (послуги)", "Од.", "Кількість", "Ціна без ПДВ", "Сума без ПДВ"].forEach((t, c) => put(b, 8, c, t, hdr));
  s.rowH.set(8, 36);
  const first = 9, n = 5;
  for (let i = 0; i < n; i++) {
    const r = first + i;
    put(b, r, 0, i + 1, { ...boxed, h: "center" });
    put(b, r, 1, i === 0 ? (actTitle ? "Послуга" : "Товар") : null, { ...boxed, wrap: true });
    put(b, r, 2, i === 0 ? (actTitle ? "посл." : "шт.") : null, { ...boxed, h: "center" });
    put(b, r, 3, i === 0 ? 1 : null, { ...boxed, h: "center" });
    put(b, r, 4, i === 0 ? 1000 : null, { ...boxed, fmt: MONEY });
    put(b, r, 5, null, { ...boxed, fmt: MONEY }, `IF(D${r + 1}*E${r + 1}=0,"",ROUND(D${r + 1}*E${r + 1},2))`);
  }
  const t = first + n;
  const tot = (r: number, label: string, f: string, bold = false) => {
    put(b, r, 4, label, { b: bold, h: "right" });
    put(b, r, 5, null, { ...boxed, fmt: MONEY, b: bold }, f);
  };
  tot(t, "Разом без ПДВ:", `SUM(F${first + 1}:F${t})`);
  tot(t + 1, "ПДВ 20%:", `ROUND(F${t + 1}*20%,2)`);
  tot(t + 2, actTitle ? "Разом з ПДВ:" : "Всього з ПДВ:", `F${t + 1}+F${t + 2}`, true);
  put(b, t + 4, 0, "Всього на суму:", { b: true });
  s.merges.push({ r0: t + 4, c0: 0, r1: t + 4, c1: 1 });
  put(b, t + 5, 0, null, { b: true, wrap: true, v: "top" }, `SUMWORDS(F${t + 3})`);
  s.merges.push({ r0: t + 5, c0: 0, r1: t + 5, c1: 5 });
  s.rowH.set(t + 5, 36);
  put(b, t + 6, 0, null, {}, `"У т.ч. ПДВ: "&SUMWORDS(F${t + 2})`);
  s.merges.push({ r0: t + 6, c0: 0, r1: t + 6, c1: 5 });
  if (actTitle) {
    put(b, t + 8, 0, "Роботи (послуги) виконано повністю й вчасно. Сторони претензій одна до одної не мають.");
    s.merges.push({ r0: t + 8, c0: 0, r1: t + 8, c1: 5 });
    put(b, t + 10, 1, "Від Виконавця:", { b: true });
    put(b, t + 10, 3, "Від Замовника:", { b: true });
    put(b, t + 12, 1, "______________ Ім'я ПРІЗВИЩЕ");
    put(b, t + 12, 3, "______________ Ім'я ПРІЗВИЩЕ");
  } else {
    put(b, t + 8, 1, "Виписав(ла): ______________ Ім'я ПРІЗВИЩЕ");
    put(b, t + 9, 1, "Рахунок дійсний до сплати до __.__.20__");
  }
  b.recalc();
}

export const SHEET_TEMPLATES: SheetTemplate[] = [
  { key: "sh.tpl.invoice", make: (b) => invoice(b, false) },
  { key: "sh.tpl.act", make: (b) => invoice(b, true) },
];
