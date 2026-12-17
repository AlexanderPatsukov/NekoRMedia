//! Quick add: an everyday phrase into a record, in Russian or English, without a neural network. «завтра в 7
//! тренировка по пн ср пт, напомни за 30 мин» becomes an event at 07:00 on Mon, Wed and Fri from tomorrow with a
//! reminder 30 minutes before. The words that were understood are cut out of the title; what is left is the title.
//! Pieces that look like a date or a time but were not understood come back in `unsure`, so the page can offer the
//! Assistant instead of guessing.

use super::recur::{expand, Freq, Rule};
use super::{Cal, Item, Kind, FMT};
use chrono::{Datelike, Duration, Months, NaiveDate, NaiveDateTime, NaiveTime, Timelike, Weekday};
use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Parsed {
    /// the record as it would be added (no id yet)
    pub item: Item,
    /// words that look like a date or a time and were not understood
    pub unsure: Vec<String>,
    /// "@name" that names no calendar
    pub no_calendar: Option<String>,
}

// ------------------------------------------------------------ words

#[derive(Clone, Debug)]
struct Tok {
    /// lower case, "ё" read as "е"
    w: String,
    /// where it is in the phrase (bytes)
    a: usize,
    b: usize,
}

/// The phrase cut into words at spaces and commas; brackets, quotes and a full stop at the end go, but "!", "#" and
/// "@" in front and the inside of "15:00", "14.03" or "15:00–16:30" stay.
fn tokens(text: &str) -> Vec<Tok> {
    let mut out = vec![];
    let mut push = |a: usize, b: usize| {
        let raw = &text[a..b];
        let lead = raw.len() - raw.trim_start_matches(['(', '«', '"', '\'', '“', '„', '[']).len();
        let rest = &raw[lead..];
        let keep_bang = rest.starts_with('!');
        let trimmed = rest.trim_end_matches(|c: char| matches!(c, '.' | ';' | ':' | '?' | ')' | '»' | '"' | '\'' | '”' | ']') || (c == '!' && !keep_bang));
        if trimmed.is_empty() {
            return;
        }
        let (a2, b2) = (a + lead, a + lead + trimmed.len());
        out.push(Tok { w: trimmed.to_lowercase().replace('ё', "е"), a: a2, b: b2 });
    };
    let mut start = None;
    for (i, c) in text.char_indices() {
        if c.is_whitespace() || c == ',' || c == ';' {
            if let Some(s) = start.take() {
                push(s, i);
            }
        } else if start.is_none() {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        push(s, text.len());
    }
    out
}

fn num(s: &str) -> Option<u32> {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()) {
        return s.parse().ok();
    }
    Some(match s {
        "один" | "одна" | "одну" | "одно" | "one" => 1,
        "два" | "две" | "two" => 2,
        "три" | "three" => 3,
        "четыре" | "four" => 4,
        "пять" | "five" => 5,
        "шесть" | "six" => 6,
        "семь" | "seven" => 7,
        "восемь" | "eight" => 8,
        "девять" | "nine" => 9,
        "десять" | "ten" => 10,
        "пятнадцать" | "fifteen" => 15,
        "двадцать" | "twenty" => 20,
        "тридцать" | "thirty" => 30,
        "сорок" | "forty" => 40,
        "пятьдесят" | "fifty" => 50,
        _ => return None,
    })
}

/// "1,5" or "1.5" or "2" (only digits, so "nan" is not a number)
fn decimal(s: &str) -> Option<f64> {
    let s = s.replace(',', ".");
    (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit() || c == '.') && s.chars().any(|c| c.is_ascii_digit())).then(|| s.parse().ok()).flatten()
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum U {
    Min,
    Hour,
    Day,
    Week,
    Month,
    Year,
}

fn unit(s: &str) -> Option<U> {
    Some(match s {
        "м" | "мин" | "минута" | "минуту" | "минуты" | "минут" | "минутку" | "m" | "min" | "mins" | "minute" | "minutes" => U::Min,
        "ч" | "час" | "часа" | "часов" | "часик" | "h" | "hr" | "hrs" | "hour" | "hours" => U::Hour,
        "д" | "дн" | "день" | "дня" | "дней" | "сутки" | "суток" | "d" | "day" | "days" => U::Day,
        "нед" | "неделя" | "неделю" | "недели" | "недель" | "w" | "wk" | "wks" | "week" | "weeks" => U::Week,
        "мес" | "месяц" | "месяца" | "месяцев" | "month" | "months" => U::Month,
        "год" | "года" | "лет" | "y" | "yr" | "yrs" | "year" | "years" => U::Year,
        _ => return None,
    })
}

fn minutes(n: f64, u: U) -> Option<i64> {
    let k = match u {
        U::Min => 1.0,
        U::Hour => 60.0,
        U::Day => 1440.0,
        U::Week => 10080.0,
        U::Month | U::Year => return None,
    };
    Some((n * k).round() as i64)
}

fn weekday(s: &str) -> Option<(Weekday, bool)> {
    use Weekday::*;
    Some(match s {
        "пн" | "пон" | "mon" | "monday" | "понедельник" | "понедельника" => (Mon, false),
        "понедельникам" | "понедельники" | "mondays" => (Mon, true),
        "вт" | "tue" | "tues" | "tuesday" | "вторник" | "вторника" => (Tue, false),
        "вторникам" | "вторники" | "tuesdays" => (Tue, true),
        "ср" | "wed" | "wednesday" | "среда" | "среду" | "среды" | "среде" => (Wed, false),
        "средам" | "wednesdays" => (Wed, true),
        "чт" | "thu" | "thur" | "thurs" | "thursday" | "четверг" | "четверга" => (Thu, false),
        "четвергам" | "четверги" | "thursdays" => (Thu, true),
        "пт" | "fri" | "friday" | "пятница" | "пятницу" | "пятницы" => (Fri, false),
        "пятницам" | "fridays" => (Fri, true),
        "сб" | "sat" | "saturday" | "суббота" | "субботу" | "субботы" => (Sat, false),
        "субботам" | "saturdays" => (Sat, true),
        "вс" | "sun" | "sunday" | "воскресенье" | "воскресенья" => (Sun, false),
        "воскресеньям" | "sundays" => (Sun, true),
        _ => return None,
    })
}

fn month(s: &str) -> Option<u32> {
    Some(match s {
        "января" | "январь" | "янв" | "january" | "jan" => 1,
        "февраля" | "февраль" | "фев" | "february" | "feb" => 2,
        "марта" | "март" | "мар" | "march" | "mar" => 3,
        "апреля" | "апрель" | "апр" | "april" | "apr" => 4,
        "мая" | "май" | "may" => 5,
        "июня" | "июнь" | "июн" | "june" | "jun" => 6,
        "июля" | "июль" | "июл" | "july" | "jul" => 7,
        "августа" | "август" | "авг" | "august" | "aug" => 8,
        "сентября" | "сентябрь" | "сен" | "сент" | "september" | "sep" | "sept" => 9,
        "октября" | "октябрь" | "окт" | "october" | "oct" => 10,
        "ноября" | "ноябрь" | "ноя" | "нояб" | "november" | "nov" => 11,
        "декабря" | "декабрь" | "дек" | "december" | "dec" => 12,
        _ => return None,
    })
}

/// "14", "14-го", "14-е", "14th", "1st": a day of the month
fn day_num(s: &str) -> Option<u32> {
    let s = ["-го", "-е", "-ое", "-ого", "го", "th", "st", "nd", "rd"].iter().find_map(|x| s.strip_suffix(x)).unwrap_or(s);
    let n: u32 = (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit())).then(|| s.parse().ok()).flatten()?;
    (1..=31).contains(&n).then_some(n)
}

fn ordinal(s: &str) -> Option<i32> {
    Some(match s {
        "первый" | "первую" | "первое" | "первая" | "1-й" | "1-ю" | "first" | "1st" => 1,
        "второй" | "вторую" | "второе" | "вторая" | "2-й" | "2-ю" | "second" | "2nd" => 2,
        "третий" | "третью" | "третье" | "третья" | "3-й" | "3-ю" | "third" | "3rd" => 3,
        "четвертый" | "четвертую" | "четвертое" | "четвертая" | "4-й" | "4-ю" | "fourth" | "4th" => 4,
        "последний" | "последнюю" | "последнее" | "последняя" | "last" => -1,
        "предпоследний" | "предпоследнюю" | "предпоследнее" | "предпоследняя" => -2,
        _ => return None,
    })
}

/// "15:00", "9.30", "7", "9am", "9:30pm": hours and minutes, and whether it can only be a time (a colon or am/pm)
fn clock(s: &str) -> Option<(u32, u32, bool, Option<bool>)> {
    let (body, pm) = if let Some(b) = s.strip_suffix("am").or_else(|| s.strip_suffix("a.m")) {
        (b, Some(false))
    } else if let Some(b) = s.strip_suffix("pm").or_else(|| s.strip_suffix("p.m")) {
        (b, Some(true))
    } else {
        (s, None)
    };
    let (h, m, colon) = match body.split_once([':', '.']) {
        Some((h, m)) if m.len() == 2 => (h, m, true),
        Some(_) => return None,
        None => (body, "0", false),
    };
    if h.is_empty() || h.len() > 2 || !h.chars().all(|c| c.is_ascii_digit()) || !m.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let (mut h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    if m > 59 || h > 24 || (pm.is_some() && !(1..=12).contains(&h)) {
        return None;
    }
    match pm {
        Some(true) if h < 12 => h += 12,
        Some(false) if h == 12 => h = 0,
        _ => {}
    }
    if h == 24 {
        h = 0;
    }
    Some((h, m, colon || pm.is_some(), pm))
}

fn is_every(s: &str) -> bool {
    matches!(s, "каждый" | "каждая" | "каждую" | "каждое" | "каждые" | "каждого" | "каждой" | "every" | "each")
}

const CONNECTORS: &[&str] = &["в", "во", "на", "с", "со", "к", "ко", "и", "а", "до", "по", "at", "on", "in", "to", "and", "by", "for", "from", "of", "the"];

/// A date as said: a day itself ("завтра"), or a day and month with the year perhaps left out.
#[derive(Clone, Copy, Debug)]
enum D {
    Abs(NaiveDate),
    Md(u32, u32, Option<i32>),
}

// ------------------------------------------------------------ the parser

#[derive(Default)]
struct P {
    t: Vec<Tok>,
    used: Vec<bool>,
    now: NaiveDateTime,
    date: Option<D>,
    /// the date is a weekday: if its time has passed today, the same day next week
    weekday_date: bool,
    time: Option<NaiveTime>,
    end_time: Option<NaiveTime>,
    /// "на 2 часа": minutes
    dur: Option<i64>,
    /// "на 3 дня": days of a whole-day event
    days: Option<i64>,
    /// "через 20 минут": the moment itself
    rel: Option<NaiveDateTime>,
    whole: bool,
    rule: Option<Rule>,
    after_done: bool,
    reminders: Vec<i32>,
    no_remind: bool,
    remind_word: bool,
    tags: Vec<String>,
    priority: u8,
    cal_word: Option<String>,
    birthday: bool,
    ru_birthday: bool,
}

impl P {
    fn n(&self) -> usize {
        self.t.len()
    }
    fn w(&self, i: usize) -> &str {
        self.t.get(i).map(|t| t.w.as_str()).unwrap_or("")
    }
    fn free(&self, i: usize) -> bool {
        i < self.t.len() && !self.used[i]
    }
    fn frees(&self, i: usize, n: usize) -> bool {
        (i..i + n).all(|k| self.free(k))
    }
    fn take(&mut self, i: usize, n: usize) {
        for k in i..(i + n).min(self.t.len()) {
            self.used[k] = true;
        }
    }
    fn today(&self) -> NaiveDate {
        self.now.date()
    }

    /// "30 минут", "час", "полтора часа", "1h", "an hour": an amount, its unit and how many words
    fn dur(&self, i: usize) -> Option<(f64, U, usize)> {
        let s = self.w(i);
        let r = if s == "полчаса" || s == "полчасика" {
            Some((30.0, U::Min, 1))
        } else if (s == "полтора" || s == "полторы") && unit(self.w(i + 1)).is_some() {
            Some((1.5, unit(self.w(i + 1))?, 2))
        } else if s == "half" && self.w(i + 1) == "an" && self.w(i + 2) == "hour" {
            Some((30.0, U::Min, 3))
        } else if let (Some(n), Some(u)) = (decimal(s).or_else(|| num(s).map(f64::from)), unit(self.w(i + 1))) {
            Some((n, u, 2))
        } else if let Some(k) = s.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == ',')).filter(|&k| k > 0) {
            match (decimal(&s[..k]), unit(&s[k..])) {
                (Some(n), Some(u)) => Some((n, u, 1)),
                _ => None,
            }
        } else if (s == "a" || s == "an") && unit(self.w(i + 1)).is_some() {
            Some((1.0, unit(self.w(i + 1))?, 2))
        } else if matches!(s, "час" | "минуту" | "день" | "сутки" | "неделю" | "месяц" | "год" | "hour" | "minute" | "day" | "week" | "month" | "year") {
            Some((1.0, unit(s)?, 1))
        } else {
            None
        };
        r.filter(|&(n, _, l)| n > 0.0 && self.frees(i, l))
    }

    /// "пн ср и пт", "mondays and fridays": the weekdays, how many words, whether one was said in the plural
    fn weekdays(&self, i: usize) -> Option<(Vec<Weekday>, usize, bool)> {
        let (mut v, mut k, mut plural) = (vec![], i, false);
        while self.free(k) {
            let Some((d, p)) = weekday(self.w(k)) else { break };
            v.push(d);
            plural |= p;
            k += 1;
            if self.free(k) && matches!(self.w(k), "и" | "and" | "&" | "/" | "+") && self.free(k + 1) && weekday(self.w(k + 1)).is_some() {
                k += 1;
            }
        }
        (!v.is_empty()).then_some((v, k - i, plural))
    }

    /// A date at `i` and how many words it takes (the words "года", "г" after a year included).
    fn date_at(&self, i: usize) -> Option<(D, usize)> {
        let today = self.today();
        let s = self.w(i);
        let r = match s {
            "сегодня" | "today" | "tonight" => Some((D::Abs(today), 1)),
            "завтра" | "tomorrow" | "tmrw" | "tmr" => Some((D::Abs(today + Duration::days(1)), 1)),
            "послезавтра" => Some((D::Abs(today + Duration::days(2)), 1)),
            "the" if self.w(i + 1) == "day" && self.w(i + 2) == "after" && self.w(i + 3) == "tomorrow" => Some((D::Abs(today + Duration::days(2)), 4)),
            "day" if self.w(i + 1) == "after" && self.w(i + 2) == "tomorrow" => Some((D::Abs(today + Duration::days(2)), 3)),
            _ => None,
        };
        if let Some(r) = r {
            return self.frees(i, r.1).then_some(r);
        }
        let year_at = |k: usize| -> Option<(i32, usize)> {
            let y = self.w(k).strip_suffix("г").unwrap_or(self.w(k));
            let y: i32 = (y.len() == 4 && y.chars().all(|c| c.is_ascii_digit())).then(|| y.parse().ok()).flatten()?;
            if !(1900..=2200).contains(&y) || !self.free(k) {
                return None;
            }
            let extra = usize::from(self.free(k + 1) && matches!(self.w(k + 1), "года" | "год" | "г"));
            Some((y, 1 + extra))
        };
        // 2027-03-14
        if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
            return Some((D::Abs(d), 1));
        }
        // 14.03, 14.03.2027, 14/03/27
        let parts: Vec<&str> = s.split(['.', '/']).collect();
        if (2..=3).contains(&parts.len()) && parts.iter().all(|p| !p.is_empty() && p.len() <= 4 && p.chars().all(|c| c.is_ascii_digit())) {
            let (d, m) = (parts[0].parse::<u32>().ok()?, parts[1].parse::<u32>().ok()?);
            if parts[0].len() <= 2 && parts[1].len() <= 2 && (1..=31).contains(&d) && (1..=12).contains(&m) {
                let y = match parts.get(2) {
                    Some(y) if y.len() == 4 => Some(y.parse::<i32>().ok()?),
                    Some(y) if y.len() == 2 => {
                        let y: i32 = y.parse().ok()?;
                        Some(if y <= today.year() % 100 + 10 { 2000 + y } else { 1900 + y })
                    }
                    Some(_) => return None,
                    None => None,
                };
                NaiveDate::from_ymd_opt(y.unwrap_or(2000), m, d)?;
                let extra = usize::from(y.is_some() && self.free(i + 1) && matches!(self.w(i + 1), "года" | "год" | "г"));
                return Some((D::Md(m, d, y), 1 + extra));
            }
            return None;
        }
        // 14 марта (1996 года), 14th of march
        if let Some(d) = day_num(s) {
            let of = usize::from(self.w(i + 1) == "of");
            if let Some(m) = month(self.w(i + 1 + of)).filter(|_| self.frees(i, 2 + of)) {
                let (y, yl) = year_at(i + 2 + of).map(|(y, l)| (Some(y), l)).unwrap_or((None, 0));
                NaiveDate::from_ymd_opt(y.unwrap_or(2000), m, d)?;
                return Some((D::Md(m, d, y), 2 + of + yl));
            }
            // "15 числа": this month's 15th, or next month's when it has passed
            if matches!(self.w(i + 1), "число" | "числа") && self.free(i + 1) {
                let mut dt = NaiveDate::from_ymd_opt(today.year(), today.month(), d);
                if dt.is_none_or(|x| x < today) {
                    let next = today.with_day(1)?.checked_add_months(Months::new(1))?;
                    dt = NaiveDate::from_ymd_opt(next.year(), next.month(), d);
                }
                return Some((D::Abs(dt?), 2));
            }
        }
        // march 14 (, 1996)
        if let Some(m) = month(s) {
            if let Some(d) = day_num(self.w(i + 1)).filter(|_| self.free(i + 1)) {
                let (y, yl) = year_at(i + 2).map(|(y, l)| (Some(y), l)).unwrap_or((None, 0));
                NaiveDate::from_ymd_opt(y.unwrap_or(2000), m, d)?;
                return Some((D::Md(m, d, y), 2 + yl));
            }
        }
        None
    }

    fn set_rule(&mut self, freq: Freq, interval: u32, by_day: Vec<(i32, Weekday)>, by_month_day: Vec<i32>) {
        self.rule = Some(Rule { freq, interval: interval.max(1), by_day, by_month_day, ..Default::default() });
    }

    // ---- the passes, in this order: marks, birthdays, reminders, "через", lengths, repeats, dates, times

    fn marks(&mut self, text: &str) {
        for i in 0..self.n() {
            let s = self.w(i).to_string();
            let raw = &text[self.t[i].a..self.t[i].b];
            if let Some(tag) = raw.strip_prefix('#').filter(|x| !x.is_empty()) {
                if !self.tags.iter().any(|t| t.to_lowercase() == tag.to_lowercase()) {
                    self.tags.push(tag.to_string());
                }
                self.take(i, 1);
            } else if let Some(c) = raw.strip_prefix('@').filter(|x| !x.is_empty()) {
                self.cal_word = Some(c.to_string());
                self.take(i, 1);
            } else if let Some(rest) = s.strip_prefix('!') {
                let p = match rest {
                    "" => 1,
                    "!" => 1,
                    "!!" => 2,
                    "важно" | "важное" | "важная" | "important" | "high" => 1,
                    "срочно" | "срочное" | "срочная" | "urgent" | "asap" => 2,
                    _ => continue,
                };
                self.priority = self.priority.max(p);
                self.take(i, 1);
            }
        }
    }

    fn birthday(&mut self) {
        for i in 0..self.n() {
            if !self.free(i) {
                continue;
            }
            let (len, ru) = match self.w(i) {
                "др" | "д.р" | "д/р" | "днюха" | "днюху" | "днюхи" => (1, true),
                "день" | "дня" if self.w(i + 1) == "рождения" => (2, true),
                "birthday" | "bday" | "b-day" => (1, false),
                _ => continue,
            };
            if !self.frees(i, len) {
                continue;
            }
            self.take(i, len);
            // "у мамы", "of Sasha"
            if self.free(i + len) && matches!(self.w(i + len), "у" | "of") {
                self.take(i + len, 1);
            }
            self.birthday = true;
            self.ru_birthday = ru;
            return;
        }
    }

    fn reminders(&mut self) {
        let mut i = 0;
        while i < self.n() {
            if !self.free(i) {
                i += 1;
                continue;
            }
            let s = self.w(i).to_string();
            match s.as_str() {
                "напомни" | "напомните" | "напомнить" | "напомню" | "напоминание" | "напоминалка" => {
                    self.take(i, 1);
                    self.remind_word = true;
                    if self.free(i + 1) && self.w(i + 1) == "мне" {
                        self.take(i + 1, 1);
                    }
                }
                "remind" | "reminder" => {
                    self.take(i, 1);
                    self.remind_word = true;
                    let mut k = i + 1;
                    if self.free(k) && self.w(k) == "me" {
                        self.take(k, 1);
                        k += 1;
                    }
                    if self.free(k) && self.w(k) == "to" {
                        self.take(k, 1);
                    }
                }
                "без" if matches!(self.w(i + 1), "напоминания" | "напоминаний") && self.free(i + 1) => {
                    self.take(i, 2);
                    self.no_remind = true;
                }
                "no" | "without" if matches!(self.w(i + 1), "reminder" | "reminders") && self.free(i + 1) => {
                    self.take(i, 2);
                    self.no_remind = true;
                }
                // "за 30 мин (до)", "за час и за 10 минут"
                "за" => {
                    if let Some(m) = self.dur(i + 1).and_then(|(n, u, l)| minutes(n, u).map(|m| (m, l))) {
                        self.reminders.push(m.0 as i32);
                        self.take(i, 1 + m.1);
                        let k = i + 1 + m.1;
                        if self.free(k) && self.w(k) == "до" && !(self.free(k + 1) && clock(self.w(k + 1)).is_some()) {
                            self.take(k, 1 + usize::from(self.free(k + 1) && self.w(k + 1) == "начала"));
                        }
                    }
                }
                _ => {
                    // "1h before", "30 minutes earlier"
                    if let Some((n, u, l)) = self.dur(i) {
                        if let Some(m) = minutes(n, u) {
                            if self.free(i + l) && matches!(self.w(i + l), "before" | "earlier" | "ahead" | "prior" | "beforehand") {
                                self.reminders.push(m as i32);
                                self.take(i, l + 1);
                            }
                        }
                    }
                }
            }
            i += 1;
        }
    }

    fn relative(&mut self) {
        for i in 0..self.n() {
            if !self.free(i) || !matches!(self.w(i), "через" | "in") {
                continue;
            }
            let Some((n, u, l)) = self.dur(i + 1) else { continue };
            let today = self.today();
            match u {
                U::Min | U::Hour => {
                    let m = minutes(n, u).unwrap_or(0);
                    let t = self.now + Duration::minutes(m);
                    self.rel = Some(t.with_second(0).and_then(|t| t.with_nanosecond(0)).unwrap_or(t));
                }
                U::Day | U::Week => self.date = Some(D::Abs(today + Duration::minutes(minutes(n, u).unwrap_or(0)))),
                U::Month => self.date = today.checked_add_months(Months::new(n.round() as u32)).map(D::Abs),
                U::Year => self.date = today.checked_add_months(Months::new(n.round() as u32 * 12)).map(D::Abs),
            }
            self.take(i, 1 + l);
            return;
        }
    }

    fn lengths(&mut self) {
        for i in 0..self.n() {
            if !self.free(i) || !matches!(self.w(i), "на" | "for") {
                continue;
            }
            let Some((n, u, l)) = self.dur(i + 1) else { continue };
            match u {
                U::Min | U::Hour => self.dur = minutes(n, u),
                U::Day => self.days = Some(n.round() as i64),
                U::Week => self.days = Some(n.round() as i64 * 7),
                _ => continue,
            }
            self.take(i, 1 + l);
            return;
        }
    }

    fn repeats(&mut self) {
        use Weekday::*;
        let work = vec![(0, Mon), (0, Tue), (0, Wed), (0, Thu), (0, Fri)];
        let weekend = vec![(0, Sat), (0, Sun)];
        let mut i = 0;
        while i < self.n() {
            if !self.free(i) {
                i += 1;
                continue;
            }
            let s = self.w(i).to_string();
            let simple = match s.as_str() {
                "ежедневно" | "daily" | "everyday" => Some(Freq::Daily),
                "еженедельно" | "weekly" => Some(Freq::Weekly),
                "ежемесячно" | "monthly" => Some(Freq::Monthly),
                "ежегодно" | "yearly" | "annually" => Some(Freq::Yearly),
                _ => None,
            };
            if let Some(f) = simple {
                self.set_rule(f, 1, vec![], vec![]);
                self.take(i, 1);
            } else if is_every(&s) {
                let j = i + 1;
                let freq_of = |u: U| match u {
                    U::Day => Some(Freq::Daily),
                    U::Week => Some(Freq::Weekly),
                    U::Month => Some(Freq::Monthly),
                    U::Year => Some(Freq::Yearly),
                    _ => None,
                };
                if self.w(j) == "other" && self.free(j) && unit(self.w(j + 1)).and_then(freq_of).is_some() && self.free(j + 1) {
                    self.set_rule(unit(self.w(j + 1)).and_then(freq_of).unwrap_or(Freq::Daily), 2, vec![], vec![]);
                    self.take(i, 3);
                } else if let (Some(n), Some(f)) = (num(self.w(j)), unit(self.w(j + 1)).and_then(freq_of)) {
                    if self.frees(j, 2) {
                        self.set_rule(f, n, vec![], vec![]);
                        self.take(i, 3);
                    }
                } else if let Some(f) = unit(self.w(j)).and_then(freq_of).filter(|_| self.free(j)) {
                    self.set_rule(f, 1, vec![], vec![]);
                    self.take(i, 2);
                } else if let (Some(n), Some((d, _))) = (ordinal(self.w(j)), weekday(self.w(j + 1))) {
                    if self.frees(j, 2) {
                        self.set_rule(Freq::Monthly, 1, vec![(n, d)], vec![]);
                        self.take(i, 3);
                        let k = i + 3;
                        if self.free(k) && matches!(self.w(k), "месяца" | "месяц" | "month") {
                            self.take(k, 1);
                        } else if self.free(k) && matches!(self.w(k), "of" | "in") {
                            let the = usize::from(self.w(k + 1) == "the");
                            if self.w(k + 1 + the) == "month" && self.frees(k, 2 + the) {
                                self.take(k, 2 + the);
                            }
                        }
                    }
                } else if let Some((days, l, _)) = self.weekdays(j) {
                    self.set_rule(Freq::Weekly, 1, days.into_iter().map(|d| (0, d)).collect(), vec![]);
                    self.take(i, 1 + l);
                } else if matches!(self.w(j), "будний" | "будни" | "рабочий" | "weekday") && self.free(j) {
                    self.set_rule(Freq::Weekly, 1, work.clone(), vec![]);
                    self.take(i, 2 + usize::from(self.free(j + 1) && self.w(j + 1) == "день"));
                } else if matches!(self.w(j), "выходной" | "выходные" | "weekend") && self.free(j) {
                    self.set_rule(Freq::Weekly, 1, weekend.clone(), vec![]);
                    self.take(i, 2 + usize::from(self.free(j + 1) && self.w(j + 1) == "день"));
                } else if let Some(d) = day_num(self.w(j)).filter(|_| self.free(j)) {
                    // "каждое 15 число", "каждое 15-е", "every 15th"
                    let word = self.free(j + 1) && matches!(self.w(j + 1), "число" | "числа");
                    if word || !self.w(j).chars().all(|c| c.is_ascii_digit()) {
                        self.set_rule(Freq::Monthly, 1, vec![], vec![d as i32]);
                        self.take(i, 2 + usize::from(word));
                    }
                }
            } else if s == "по" {
                if let Some((days, l, _)) = self.weekdays(i + 1) {
                    self.set_rule(Freq::Weekly, 1, days.into_iter().map(|d| (0, d)).collect(), vec![]);
                    self.take(i, 1 + l);
                } else if self.free(i + 1) && self.w(i + 1) == "будням" {
                    self.set_rule(Freq::Weekly, 1, work.clone(), vec![]);
                    self.take(i, 2);
                } else if self.free(i + 1) && self.w(i + 1) == "выходным" {
                    self.set_rule(Freq::Weekly, 1, weekend.clone(), vec![]);
                    self.take(i, 2);
                }
            } else if (s == "в" && self.w(i + 1) == "будни") || (s == "on" && matches!(self.w(i + 1), "weekdays" | "weekends")) {
                self.set_rule(Freq::Weekly, 1, if self.w(i + 1) == "weekends" { weekend.clone() } else { work.clone() }, vec![]);
                self.take(i, 2);
            } else if s == "weekdays" || s == "weekends" {
                self.set_rule(Freq::Weekly, 1, if s == "weekends" { weekend.clone() } else { work.clone() }, vec![]);
                self.take(i, 1);
            } else if let Some((days, l, true)) = self.weekdays(i + usize::from(s == "on")).filter(|_| s == "on" || weekday(&s).is_some_and(|x| x.1)) {
                // "mondays and fridays", "on mondays"
                let on = usize::from(s == "on");
                self.set_rule(Freq::Weekly, 1, days.into_iter().map(|d| (0, d)).collect(), vec![]);
                self.take(i, on + l);
            } else if ((matches!(s.as_str(), "после" | "от") && matches!(self.w(i + 1), "выполнения" | "отметки" | "галочки"))
                || (s == "after" && matches!(self.w(i + 1), "done" | "completion" | "completing")))
                && self.free(i + 1)
            {
                self.after_done = true;
                self.take(i, 2);
            } else if s == "after" && self.w(i + 1) == "it's" && self.w(i + 2) == "done" && self.frees(i, 3) {
                self.after_done = true;
                self.take(i, 3);
            } else if s == "after" && self.w(i + 1) == "it" && self.w(i + 2) == "is" && self.w(i + 3) == "done" && self.frees(i, 4) {
                self.after_done = true;
                self.take(i, 4);
            } else if s == "from" && self.w(i + 1) == "completion" && self.free(i + 1) {
                self.after_done = true;
                self.take(i, 2);
            }
            i += 1;
        }
        if self.rule.is_none() {
            return;
        }
        // the end of a repeat: "до 31 декабря", "until march 1", "10 раз", "5 times"
        for i in 0..self.n() {
            if !self.free(i) {
                continue;
            }
            if matches!(self.w(i), "до" | "until" | "till" | "по") {
                if let Some((d, l)) = self.date_at(i + 1) {
                    if let Some(day) = self.resolve(d, false) {
                        if let Some(r) = self.rule.as_mut() {
                            r.until = day.and_hms_opt(23, 59, 59);
                        }
                        self.take(i, 1 + l);
                    }
                }
            } else if let (Some(n), true) = (num(self.w(i)), matches!(self.w(i + 1), "раз" | "раза" | "times")) {
                if self.free(i + 1) && n > 0 {
                    if let Some(r) = self.rule.as_mut() {
                        r.count = Some(n);
                    }
                    self.take(i, 2);
                }
            }
        }
    }

    fn dates(&mut self) {
        for i in 0..self.n() {
            if !self.free(i) || self.date.is_some() {
                continue;
            }
            // "на завтра", "on march 14"
            let pre = usize::from(matches!(self.w(i), "на" | "on" | "к" | "by") && self.date_at(i + 1).is_some());
            if let Some((d, l)) = self.date_at(i + pre) {
                self.date = Some(d);
                self.take(i, pre + l);
                return;
            }
            // "в пятницу", "в следующую среду", "next friday", "friday"
            let s = self.w(i);
            let pre = usize::from(matches!(s, "в" | "во" | "on" | "this" | "этот" | "эту" | "это" | "этой"));
            let next = usize::from(matches!(self.w(i + pre), "следующий" | "следующую" | "следующее" | "следующей" | "next" | "след"));
            let k = i + pre + next;
            if let Some((d, false)) = weekday(self.w(k)) {
                // "sun", "sat", "mon" alone are ordinary English words
                if pre + next == 0 && self.w(k).len() <= 4 && self.w(k).is_ascii() {
                    continue;
                }
                if !self.frees(i, pre + next + 1) {
                    continue;
                }
                let today = self.today();
                let ahead = (d.num_days_from_monday() as i64 - today.weekday().num_days_from_monday() as i64).rem_euclid(7);
                let mut day = today + Duration::days(ahead);
                if next == 1 {
                    if ahead == 0 {
                        day += Duration::days(7);
                    }
                    // "next friday" said on Monday is not this week's
                    let week_end = today + Duration::days(6 - today.weekday().num_days_from_monday() as i64);
                    if day <= week_end {
                        day += Duration::days(7);
                    }
                }
                self.date = Some(D::Abs(day));
                self.weekday_date = next == 0;
                self.take(i, pre + next + 1);
                return;
            }
        }
    }

    /// "утра", "вечера", "pm" after a time: the hour moved to match; how many words that took
    fn part_of_day(&self, k: usize, h: u32) -> (u32, usize) {
        if !self.free(k) {
            return (h, 0);
        }
        match self.w(k) {
            "утра" | "am" | "a.m" => (if h == 12 { 0 } else { h }, 1),
            "вечера" | "pm" | "p.m" => (if h < 12 { h + 12 } else { h }, 1),
            "дня" => (if (1..=6).contains(&h) { h + 12 } else { h }, 1),
            "ночи" => (if h == 12 { 0 } else { h }, 1),
            "часов" | "часа" | "час" | "ч" | "o'clock" | "h" => (h, 1),
            _ => (h, 0),
        }
    }

    fn times(&mut self) {
        let dash = |s: &str| matches!(s, "-" | "–" | "—" | "до" | "по" | "to" | "till" | "until");
        // all day
        for i in 0..self.n() {
            let l = match (self.w(i), self.w(i + 1)) {
                ("весь" | "целый", "день") => 2,
                ("all", "day") => 2,
                ("all-day" | "allday", _) => 1,
                _ => 0,
            };
            if l > 0 && self.frees(i, l) {
                let pre = usize::from(i > 0 && self.free(i - 1) && self.w(i - 1) == "на");
                self.take(i - pre, l + pre);
                self.whole = true;
            }
        }
        // ranges: "15:00–16:30", "с 15 до 16:30", "from 3 to 4pm", "в 15 - 16"
        for i in 0..self.n() {
            if self.time.is_some() {
                break;
            }
            if !self.free(i) {
                continue;
            }
            let pre = usize::from(matches!(self.w(i), "с" | "со" | "from" | "в" | "во" | "at"));
            let a_at = i + pre;
            if !self.free(a_at) {
                continue;
            }
            // one word: "15:00–16:30"
            let one = self.w(a_at).split(['-', '–', '—']).collect::<Vec<_>>();
            let (a, b, len) = if one.len() == 2 {
                match (clock(one[0]), clock(one[1])) {
                    (Some(a), Some(b)) => (a, b, 1),
                    _ => continue,
                }
            } else if let (Some(a), true) = (clock(self.w(a_at)), dash(self.w(a_at + 1))) {
                match clock(self.w(a_at + 2)) {
                    Some(b) if self.frees(a_at, 3) => (a, b, 3),
                    _ => continue,
                }
            } else {
                continue;
            };
            if pre == 0 && !a.2 && !b.2 {
                continue;
            }
            let (bh, extra) = self.part_of_day(a_at + len, b.0);
            let mut ah = a.0;
            // "3-4pm": the start is in the afternoon too
            if a.3.is_none() && (b.3 == Some(true) || bh != b.0) && ah < 12 && ah + 12 <= bh {
                ah += 12;
            }
            let mut bh = bh;
            if bh * 60 + b.1 <= ah * 60 + a.1 && bh < 12 && (bh + 12) * 60 + b.1 > ah * 60 + a.1 {
                bh += 12;
            }
            self.time = NaiveTime::from_hms_opt(ah, a.1, 0);
            self.end_time = NaiveTime::from_hms_opt(bh, b.1, 0);
            self.take(i, pre + len + extra);
        }
        // one time: "в 7", "в 19:30", "at 9", "9am", "7 вечера", "в полдень"
        for i in 0..self.n() {
            if self.time.is_some() {
                break;
            }
            if !self.free(i) {
                continue;
            }
            let pre = usize::from(matches!(self.w(i), "в" | "во" | "at" | "@" | "к"));
            let k = i + pre;
            if !self.free(k) {
                continue;
            }
            if matches!(self.w(k), "полдень" | "noon" | "полночь" | "midnight") {
                self.time = NaiveTime::from_hms_opt(if matches!(self.w(k), "полдень" | "noon") { 12 } else { 0 }, 0, 0);
                self.take(i, pre + 1);
                break;
            }
            let Some((h, m, strong, _)) = clock(self.w(k)) else { continue };
            let (h2, extra) = self.part_of_day(k + 1, h);
            if pre == 0 && !strong && extra == 0 {
                continue;
            }
            // "к 3 дня" and the like
            self.time = NaiveTime::from_hms_opt(h2, m, 0);
            self.take(i, pre + 1 + extra);
        }
    }

    /// A said date as a day: without a year, this year's or (if it has passed) next year's.
    fn resolve(&self, d: D, birthday: bool) -> Option<NaiveDate> {
        match d {
            D::Abs(x) => Some(x),
            D::Md(m, d, Some(y)) => NaiveDate::from_ymd_opt(y, m, d),
            D::Md(m, d, None) => {
                let today = self.today();
                let this = NaiveDate::from_ymd_opt(today.year(), m, d).or_else(|| NaiveDate::from_ymd_opt(today.year(), m, 28))?;
                if this < today && !birthday {
                    NaiveDate::from_ymd_opt(today.year() + 1, m, d).or_else(|| NaiveDate::from_ymd_opt(today.year() + 1, m, 28))
                } else {
                    Some(this)
                }
            }
        }
    }

    /// Words left in the title that look like a date or a time.
    fn unsure(&self) -> Vec<String> {
        let mut out = vec![];
        for (i, t) in self.t.iter().enumerate() {
            if self.used[i] {
                continue;
            }
            let s = t.w.as_str();
            let digits = s.chars().any(|c| c.is_ascii_digit());
            let timeish = digits && (s.contains(':') || s.ends_with("am") || s.ends_with("pm") || (s.contains(['.', '/']) && s.split(['.', '/']).all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))));
            let words = matches!(
                s,
                "сегодня" | "завтра" | "послезавтра" | "today" | "tomorrow" | "через" | "каждый" | "каждую" | "каждое" | "каждые" | "every" | "утра" | "вечера" | "ежедневно" | "daily" | "weekly" | "полдень" | "noon" | "напомни" | "remind"
            );
            let named = (month(s).is_some() && s.chars().count() > 3) || weekday(s).is_some_and(|_| s.chars().count() > 3);
            if timeish || words || named {
                out.push(s.to_string());
            }
        }
        out
    }
}

/// A Russian name said in the genitive («др Саши», «у Ильи») back in the nominative: Саша, Илья. Only the endings
/// that cannot be a nominative are changed («Саша», «Оля», «Иван» stay as they are).
fn nominative(w: &str) -> String {
    let ch: Vec<char> = w.chars().collect();
    let n = ch.len();
    if n < 3 {
        return w.to_string();
    }
    let low = |c: char| c.to_lowercase().next().unwrap_or(c);
    let stem: String = ch[..n - 1].iter().collect();
    let (last, prev) = (low(ch[n - 1]), low(ch[n - 2]));
    match last {
        'и' if "шжчщкгх".contains(prev) => format!("{stem}а"),
        'и' if prev.is_alphabetic() && !"аеёиоуыэюя".contains(prev) || prev == 'ь' || prev == 'и' => format!("{stem}я"),
        'ы' => format!("{stem}а"),
        'я' if prev == 'е' || prev == 'а' => format!("{stem}й"),
        _ => w.to_string(),
    }
}

/// The calendar "@name" means: its name, its id, or a usual word for the two that come with the app.
fn find_cal(cals: &[Cal], word: &str) -> Option<String> {
    let w = word.to_lowercase();
    if let Some(c) = cals.iter().find(|c| c.id.to_lowercase() == w || (!c.name.is_empty() && c.name.to_lowercase() == w)) {
        return Some(c.id.clone());
    }
    let id = match w.as_str() {
        "личное" | "личный" | "личные" | "личн" | "personal" | "home" | "дом" => "personal",
        "работа" | "рабочий" | "рабочее" | "раб" | "work" | "job" => "work",
        _ => return None,
    };
    cals.iter().find(|c| c.id == id).map(|c| c.id.clone())
}

/// The title: the phrase with the understood words cut out, spaces and commas tidied, the first letter capital.
fn title_of(text: &str, p: &P) -> String {
    let mut s = String::new();
    let mut last = 0;
    for (k, t) in p.t.iter().enumerate() {
        if p.used[k] {
            s.push_str(&text[last..t.a]);
            s.push(' ');
            last = t.b;
        }
    }
    s.push_str(&text[last..]);
    let mut s = s.split_whitespace().collect::<Vec<_>>().join(" ").replace(" ,", ",").replace(" ;", ";");
    while s.contains(",,") {
        s = s.replace(",,", ",");
    }
    let s = s.trim_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ':' | '-' | '–' | '—')).to_string();
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => s,
    }
}

/// The phrase as a record. `cals` names the calendars for "@name"; `now` is the local wall-clock time.
pub fn parse(text: &str, now: NaiveDateTime, cals: &[Cal]) -> Parsed {
    let t = tokens(text);
    let mut p = P { used: vec![false; t.len()], t, now, ..Default::default() };
    p.marks(text);
    p.birthday();
    p.reminders();
    p.relative();
    p.lengths();
    p.repeats();
    p.dates();
    p.times();
    // a preposition left alone in front of what was understood ("в" of "в 7" taken, "на" before a taken date)
    for i in 0..p.n() {
        if !p.used[i] && CONNECTORS.contains(&p.w(i)) && (i + 1 == p.n() || p.used[i + 1]) {
            p.used[i] = true;
        }
    }

    let mut it = Item { title: title_of(text, &p), tags: p.tags.clone(), priority: p.priority, ..Default::default() };
    let mut no_calendar = None;
    if let Some(w) = &p.cal_word {
        match find_cal(cals, w) {
            Some(id) => it.calendar = id,
            None => no_calendar = Some(w.clone()),
        }
    }
    let unsure = p.unsure();
    let day = |d: NaiveDate| d.format("%Y-%m-%d").to_string();
    let date = p.date.and_then(|d| p.resolve(d, p.birthday));

    // a birthday: a whole day every year, from the year of birth when it was said
    if p.birthday && date.is_some() {
        let d = date.unwrap_or(now.date());
        it.kind = Kind::Birthday;
        it.birth_year = matches!(p.date, Some(D::Md(_, _, Some(_)))).then_some(d.year());
        it.start = Some(day(d));
        it.rrule = Some("FREQ=YEARLY".into());
        let name = it.title.trim_end_matches("'s").trim_end_matches("’s").to_string();
        it.title = if p.ru_birthday && !name.contains(' ') { nominative(&name) } else { name };
        return Parsed { item: it, unsure, no_calendar };
    }

    // when: the moment of "через 20 минут", or a day and a time
    let mut at: Option<NaiveDateTime> = p.rel;
    if at.is_none() {
        if let Some(tm) = p.time {
            let mut dt = date.unwrap_or(now.date()).and_time(tm);
            if dt <= now && p.rule.is_none() {
                if date.is_none() {
                    dt += Duration::days(1);
                } else if p.weekday_date {
                    dt += Duration::days(7);
                }
            }
            at = Some(dt);
        }
    }
    let timed = at.is_some() && !p.whole;
    let whole_from = |at: Option<NaiveDateTime>| at.map(|t| t.date()).or(date);

    // a repeat that starts on a day it does not fall on moves to its first day
    let mut start_dt: Option<NaiveDateTime> = if timed { at } else { whole_from(at).map(|d| d.and_time(NaiveTime::MIN)) };
    if let Some(rule) = &p.rule {
        if p.after_done {
            let n = rule.interval.max(1)
                * match rule.freq {
                    Freq::Daily => 1,
                    Freq::Weekly => 7,
                    Freq::Monthly => 30,
                    Freq::Yearly => 365,
                };
            it.after_done = Some(n);
            start_dt.get_or_insert(now.date().and_time(NaiveTime::MIN));
        } else {
            let mut from = start_dt.unwrap_or(now.date().and_time(NaiveTime::MIN));
            if timed && date.is_none() && p.rel.is_none() && from <= now {
                from += Duration::days(1);
            }
            let first = expand(from, rule, from, from + Duration::days(800), &[], 1).into_iter().next().unwrap_or(from);
            start_dt = Some(first);
            it.rrule = Some(rule.to_rrule());
        }
    }

    // the kind: a time "через" or a bare "напомни" is a task to tick; another time or a length is an event
    let has_len = p.end_time.is_some() || p.dur.is_some() || p.days.is_some();
    it.kind = if p.whole || (timed && (has_len || !(p.rel.is_some() || (p.remind_word && p.reminders.is_empty())))) || (!timed && p.days.is_some()) {
        Kind::Event
    } else {
        Kind::Task
    };
    if p.whole && start_dt.is_none() {
        start_dt = Some(now.date().and_time(NaiveTime::MIN));
    }
    if p.days.is_some() && start_dt.is_none() {
        start_dt = Some(now.date().and_time(NaiveTime::MIN));
    }
    if let Some(s) = start_dt {
        if timed {
            it.start = Some(s.format(FMT).to_string());
            let end = if let Some(e) = p.end_time {
                let mut e = s.date().and_time(e);
                if e <= s {
                    e += Duration::days(1);
                }
                Some(e)
            } else if let Some(m) = p.dur {
                Some(s + Duration::minutes(m))
            } else if it.kind == Kind::Event {
                Some(s + Duration::minutes(60))
            } else {
                None
            };
            it.end = end.map(|e| e.format(FMT).to_string());
        } else {
            it.start = Some(day(s.date()));
            if let Some(n) = p.days.filter(|&n| n > 1) {
                it.end = Some(day(s.date() + Duration::days(n - 1)));
            }
        }
    }
    if it.kind == Kind::Task && !timed {
        it.estimate = p.dur.map(|m| m as u32);
    }
    // reminders: those said; a task at a time rings at that time; else the defaults
    it.reminders = if p.no_remind {
        Some(vec![])
    } else if !p.reminders.is_empty() {
        let mut r = p.reminders.clone();
        r.sort_unstable();
        r.dedup();
        Some(r)
    } else if it.kind == Kind::Task && timed {
        Some(vec![0])
    } else {
        None
    };
    Parsed { item: it, unsure, no_calendar }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::tests::dt;

    fn cals() -> Vec<Cal> {
        crate::calendar::Data::default().calendars
    }
    /// Thursday 17 December 2026, 14:55
    fn now() -> NaiveDateTime {
        dt("2026-12-17T14:55")
    }
    fn p(s: &str) -> Item {
        parse(s, now(), &cals()).item
    }

    #[test]
    fn the_examples_from_the_task() {
        let a = p("завтра в 7 тренировка по пн ср пт, напомни за 30 мин");
        assert_eq!((a.kind.clone(), a.title.as_str()), (Kind::Event, "Тренировка"));
        assert_eq!(a.start.as_deref(), Some("2026-12-18T07:00"));
        assert_eq!(a.end.as_deref(), Some("2026-12-18T08:00"));
        assert_eq!(a.rrule.as_deref(), Some("FREQ=WEEKLY;BYDAY=MO,WE,FR"));
        assert_eq!(a.reminders, Some(vec![30]));

        let b = p("созвон с Димой в пятницу 15:00–16:30 #работа");
        assert_eq!((b.kind.clone(), b.title.as_str()), (Kind::Event, "Созвон с Димой"));
        assert_eq!((b.start.as_deref(), b.end.as_deref()), (Some("2026-12-18T15:00"), Some("2026-12-18T16:30")));
        assert_eq!(b.tags, vec!["работа"]);

        let c = p("через 20 минут вытащить пиццу");
        assert_eq!((c.kind.clone(), c.title.as_str()), (Kind::Task, "Вытащить пиццу"));
        assert_eq!(c.start.as_deref(), Some("2026-12-17T15:15"));
        assert_eq!(c.reminders, Some(vec![0]));

        let d = p("каждую последнюю пятницу месяца сдать отчёт !важно");
        assert_eq!((d.kind.clone(), d.title.as_str(), d.priority), (Kind::Task, "Сдать отчёт", 1));
        assert_eq!(d.rrule.as_deref(), Some("FREQ=MONTHLY;BYDAY=-1FR"));
        assert_eq!(d.start.as_deref(), Some("2026-12-25"));

        let e = p("полить цветы каждые 4 дня после выполнения");
        assert_eq!((e.kind.clone(), e.title.as_str()), (Kind::Task, "Полить цветы"));
        assert_eq!((e.after_done, e.rrule.as_deref(), e.start.as_deref()), (Some(4), None, Some("2026-12-17")));

        let f = p("купить молоко");
        assert_eq!((f.kind.clone(), f.title.as_str(), f.start.as_deref()), (Kind::Task, "Купить молоко", None));

        let g = p("др Саши 14 марта 1996");
        assert_eq!((g.kind.clone(), g.title.as_str(), g.birth_year), (Kind::Birthday, "Саша", Some(1996)));
        assert_eq!((g.start.as_deref(), g.rrule.as_deref()), (Some("1996-03-14"), Some("FREQ=YEARLY")));

        let h = p("tomorrow 9am dentist, remind 1h before");
        assert_eq!((h.kind.clone(), h.title.as_str()), (Kind::Event, "Dentist"));
        assert_eq!((h.start.as_deref(), h.end.as_deref()), (Some("2026-12-18T09:00"), Some("2026-12-18T10:00")));
        assert_eq!(h.reminders, Some(vec![60]));
    }

    #[test]
    fn the_quick_window_example() {
        let a = p("завтра в 9 зубной");
        assert_eq!((a.title.as_str(), a.start.as_deref()), ("Зубной", Some("2026-12-18T09:00")));
    }

    #[test]
    fn dates_at_the_turn_of_a_month_and_a_year() {
        let late = dt("2026-12-31T23:00");
        let q = |s: &str| parse(s, late, &cals()).item;
        assert_eq!(q("завтра позвонить").start.as_deref(), Some("2027-01-01"));
        assert_eq!(q("через 2 часа спать").start.as_deref(), Some("2027-01-01T01:00"));
        assert_eq!(q("5 января сдать").start.as_deref(), Some("2027-01-05"));
        assert_eq!(q("14.02 подарок").start.as_deref(), Some("2027-02-14"));
        // the 31st of December was a Thursday; Friday is the next day, in the next year
        assert_eq!(q("в пятницу кино").start.as_deref(), Some("2027-01-01"));
        assert_eq!(q("через месяц проверить").start.as_deref(), Some("2027-01-31"));
        let jan = dt("2027-01-31T10:00");
        assert_eq!(parse("через месяц продлить", jan, &cals()).item.start.as_deref(), Some("2027-02-28"));
        // a time already gone today is tomorrow's
        assert_eq!(q("в 22:00 созвон").start.as_deref(), Some("2027-01-01T22:00"));
        assert_eq!(q("dec 30 2027 party").start.as_deref(), Some("2027-12-30"));
        assert_eq!(q("march 3rd lunch").start.as_deref(), Some("2027-03-03"));
    }

    #[test]
    fn times_and_ranges() {
        assert_eq!(p("в 7 вечера кино").start.as_deref(), Some("2026-12-17T19:00"));
        assert_eq!(p("в 3 дня врач").start.as_deref(), Some("2026-12-17T15:00"));
        let r = p("с 15 до 16:30 встреча");
        assert_eq!((r.start.as_deref(), r.end.as_deref()), (Some("2026-12-17T15:00"), Some("2026-12-17T16:30")));
        let r = p("meeting friday 3-4pm");
        assert_eq!((r.title.as_str(), r.start.as_deref(), r.end.as_deref()), ("Meeting", Some("2026-12-18T15:00"), Some("2026-12-18T16:00")));
        let r = p("в 15:00 монтаж на 2 часа");
        assert_eq!((r.kind.clone(), r.end.as_deref()), (Kind::Event, Some("2026-12-17T17:00")));
        let r = p("отпуск 28 декабря на 5 дней");
        assert_eq!((r.kind.clone(), r.start.as_deref(), r.end.as_deref()), (Kind::Event, Some("2026-12-28"), Some("2027-01-01")));
        let r = p("в полдень обед");
        assert_eq!(r.start.as_deref(), Some("2026-12-18T12:00"));
        let r = p("29 декабря весь день конференция");
        assert_eq!((r.kind.clone(), r.start.as_deref(), r.end), (Kind::Event, Some("2026-12-29"), None));
    }

    #[test]
    fn repeats_said_in_other_ways() {
        assert_eq!(p("каждый день в 7:00 зарядка").rrule.as_deref(), Some("FREQ=DAILY"));
        assert_eq!(p("каждый день в 7:00 зарядка").start.as_deref(), Some("2026-12-18T07:00"));
        assert_eq!(p("every monday and wednesday gym").rrule.as_deref(), Some("FREQ=WEEKLY;BYDAY=MO,WE"));
        assert_eq!(p("every monday and wednesday gym").start.as_deref(), Some("2026-12-21"));
        assert_eq!(p("по будням стендап в 10").rrule.as_deref(), Some("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"));
        assert_eq!(p("каждые 2 недели уборка").rrule.as_deref(), Some("FREQ=WEEKLY;INTERVAL=2"));
        assert_eq!(p("каждое 15 число оплатить интернет").rrule.as_deref(), Some("FREQ=MONTHLY;BYMONTHDAY=15"));
        assert_eq!(p("каждое 15 число оплатить интернет").start.as_deref(), Some("2027-01-15"));
        assert_eq!(p("every first monday of the month review").rrule.as_deref(), Some("FREQ=MONTHLY;BYDAY=1MO"));
        assert_eq!(p("every first monday of the month review").title, "Review");
        let n = p("ежедневно витамины 10 раз");
        assert_eq!((n.rrule.as_deref(), n.title.as_str()), (Some("FREQ=DAILY;COUNT=10"), "Витамины"));
        let u = p("каждую неделю звонить маме до 31 января");
        assert_eq!(u.rrule.as_deref(), Some("FREQ=WEEKLY;UNTIL=20270131T235959"));
        assert_eq!(u.title, "Звонить маме");
    }

    #[test]
    fn marks_and_reminders() {
        let a = p("отчёт !!! #работа #срочное @работа");
        assert_eq!((a.priority, a.tags.clone(), a.calendar.as_str(), a.title.as_str()), (2, vec!["работа".to_string(), "срочное".to_string()], "work", "Отчёт"));
        let r = parse("план @дача", now(), &cals());
        assert_eq!((r.no_calendar.as_deref(), r.item.title.as_str()), (Some("дача"), "План"));
        let b = p("завтра в 10 встреча, напомни за час и за 10 минут");
        assert_eq!(b.reminders, Some(vec![10, 60]));
        let c = p("напомни в 9 позвонить маме");
        assert_eq!((c.kind.clone(), c.title.as_str(), c.reminders.clone()), (Kind::Task, "Позвонить маме", Some(vec![0])));
        let d = p("remind me to call mom in 2 hours");
        assert_eq!((d.kind.clone(), d.title.as_str(), d.start.as_deref()), (Kind::Task, "Call mom", Some("2026-12-17T16:55")));
        let e = p("завтра в 8 поезд без напоминания");
        assert_eq!((e.title.as_str(), e.reminders), ("Поезд", Some(vec![])));
    }

    #[test]
    fn birthdays() {
        let a = p("день рождения у мамы 3 мая");
        assert_eq!((a.kind.clone(), a.title.as_str(), a.birth_year, a.start.as_deref()), (Kind::Birthday, "Мама", None, Some("2026-05-03")));
        assert_eq!(p("др Ильи 2 июня").title, "Илья");
        assert_eq!(p("др Сергея 2 июня").title, "Сергей");
        assert_eq!(p("др Оля 2 июня").title, "Оля");
        assert_eq!(p("Sasha's birthday march 14").title, "Sasha");
    }

    #[test]
    fn unsure_words_are_named() {
        assert!(p("купить 2 молока").title == "Купить 2 молока");
        assert!(parse("купить 2 молока", now(), &cals()).unsure.is_empty());
        let r = parse("встреча 31.02 утром", now(), &cals());
        assert_eq!(r.unsure, vec!["31.02"]);
        let r = parse("каждый раз смеюсь", now(), &cals());
        assert_eq!(r.unsure, vec!["каждый"]);
    }
}
