//! Repeats: the part of RFC 5545's RRULE the Calendar needs (FREQ, INTERVAL, BYDAY with "last Friday" style numbers,
//! BYMONTHDAY, BYMONTH, COUNT, UNTIL), exceptions (EXDATE) and "N days after it was done". Written here rather than
//! taken from a library: the subset is small and the .ics files must read and write back without loss.
//! Times are wall-clock times ("07:00"), so a daily 07:00 stays at 07:00 across a change of the clocks.

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, Weekday};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Freq {
    #[default]
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Rule {
    pub freq: Freq,
    pub interval: u32,
    /// weekdays, each with its number in the month or year (0: every one, 1: the first, -1: the last)
    pub by_day: Vec<(i32, Weekday)>,
    pub by_month_day: Vec<i32>,
    pub by_month: Vec<u32>,
    pub count: Option<u32>,
    pub until: Option<NaiveDateTime>,
    /// parts this code does not use, kept so the rule is written back as it came
    pub rest: Vec<String>,
}

const DAYS: [(&str, Weekday); 7] = [("MO", Weekday::Mon), ("TU", Weekday::Tue), ("WE", Weekday::Wed), ("TH", Weekday::Thu), ("FR", Weekday::Fri), ("SA", Weekday::Sat), ("SU", Weekday::Sun)];

fn weekday(s: &str) -> Option<Weekday> {
    DAYS.iter().find(|(n, _)| n.eq_ignore_ascii_case(s)).map(|(_, d)| *d)
}
fn day_name(d: Weekday) -> &'static str {
    DAYS.iter().find(|(_, x)| *x == d).map(|(n, _)| *n).unwrap_or("MO")
}

/// "20271231", "20271231T235959" or "20271231T235959Z" (the Z is read as local time: a day's end either way)
pub fn ics_time(s: &str) -> Option<NaiveDateTime> {
    let s = s.trim().trim_end_matches('Z');
    if let Ok(t) = NaiveDateTime::parse_from_str(s, "%Y%m%dT%H%M%S") {
        return Some(t);
    }
    NaiveDate::parse_from_str(s, "%Y%m%d").ok().map(|d| d.and_hms_opt(23, 59, 59).unwrap())
}

impl Rule {
    pub fn parse(s: &str) -> Result<Rule, String> {
        let s = s.trim();
        let s = s.strip_prefix("RRULE:").unwrap_or(s);
        let mut r = Rule { interval: 1, ..Default::default() };
        let mut freq = None;
        for part in s.split(';').filter(|p| !p.is_empty()) {
            let (k, v) = part.split_once('=').ok_or_else(|| format!("bad part {part}"))?;
            match k.to_ascii_uppercase().as_str() {
                "FREQ" => {
                    freq = Some(match v.to_ascii_uppercase().as_str() {
                        "DAILY" => Freq::Daily,
                        "WEEKLY" => Freq::Weekly,
                        "MONTHLY" => Freq::Monthly,
                        "YEARLY" => Freq::Yearly,
                        f => return Err(format!("unsupported FREQ {f}")),
                    })
                }
                "INTERVAL" => r.interval = v.parse::<u32>().map_err(|_| format!("bad INTERVAL {v}"))?.max(1),
                "COUNT" => r.count = Some(v.parse().map_err(|_| format!("bad COUNT {v}"))?),
                "UNTIL" => r.until = Some(ics_time(v).ok_or_else(|| format!("bad UNTIL {v}"))?),
                "BYDAY" => {
                    for d in v.split(',') {
                        let d = d.trim();
                        let (n, name) = d.split_at(d.len().saturating_sub(2));
                        let wd = weekday(name).ok_or_else(|| format!("bad BYDAY {d}"))?;
                        let n = if n.is_empty() { 0 } else { n.trim_start_matches('+').parse::<i32>().map_err(|_| format!("bad BYDAY {d}"))? };
                        r.by_day.push((n, wd));
                    }
                }
                "BYMONTHDAY" => {
                    for d in v.split(',') {
                        let n: i32 = d.trim().parse().map_err(|_| format!("bad BYMONTHDAY {d}"))?;
                        if n == 0 || !(-31..=31).contains(&n) {
                            return Err(format!("bad BYMONTHDAY {d}"));
                        }
                        r.by_month_day.push(n);
                    }
                }
                "BYMONTH" => {
                    for d in v.split(',') {
                        let n: u32 = d.trim().parse().map_err(|_| format!("bad BYMONTH {d}"))?;
                        if !(1..=12).contains(&n) {
                            return Err(format!("bad BYMONTH {d}"));
                        }
                        r.by_month.push(n);
                    }
                }
                // WKST and the rest: kept as they are
                _ => r.rest.push(part.to_string()),
            }
        }
        r.freq = freq.ok_or("no FREQ")?;
        Ok(r)
    }

    pub fn to_rrule(&self) -> String {
        let mut p = vec![format!(
            "FREQ={}",
            match self.freq {
                Freq::Daily => "DAILY",
                Freq::Weekly => "WEEKLY",
                Freq::Monthly => "MONTHLY",
                Freq::Yearly => "YEARLY",
            }
        )];
        if self.interval > 1 {
            p.push(format!("INTERVAL={}", self.interval));
        }
        if !self.by_day.is_empty() {
            p.push(format!("BYDAY={}", self.by_day.iter().map(|(n, d)| if *n == 0 { day_name(*d).to_string() } else { format!("{n}{}", day_name(*d)) }).collect::<Vec<_>>().join(",")));
        }
        if !self.by_month_day.is_empty() {
            p.push(format!("BYMONTHDAY={}", self.by_month_day.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",")));
        }
        if !self.by_month.is_empty() {
            p.push(format!("BYMONTH={}", self.by_month.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",")));
        }
        if let Some(c) = self.count {
            p.push(format!("COUNT={c}"));
        }
        if let Some(u) = self.until {
            p.push(format!("UNTIL={}", u.format("%Y%m%dT%H%M%S")));
        }
        p.extend(self.rest.iter().cloned());
        p.join(";")
    }
}

pub fn days_in_month(y: i32, m: u32) -> u32 {
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    NaiveDate::from_ymd_opt(ny, nm, 1).and_then(|d| d.pred_opt()).map(|d| d.day()).unwrap_or(28)
}

fn add_months(y: i32, m: u32, k: i64) -> (i32, u32) {
    let i = y as i64 * 12 + (m as i64 - 1) + k;
    (i.div_euclid(12) as i32, (i.rem_euclid(12) + 1) as u32)
}

/// The days of one month the rule picks (BYMONTHDAY and BYDAY; both: the days in both), in order.
fn month_days(y: i32, m: u32, r: &Rule, default_day: u32) -> Vec<NaiveDate> {
    let len = days_in_month(y, m);
    let date = |d: u32| NaiveDate::from_ymd_opt(y, m, d);
    let by_md = |n: i32| -> Option<u32> {
        let d = if n > 0 { n } else { len as i32 + 1 + n };
        (1..=len as i32).contains(&d).then_some(d as u32)
    };
    let mut out: Vec<NaiveDate> = if !r.by_month_day.is_empty() {
        let days: Vec<NaiveDate> = r.by_month_day.iter().filter_map(|&n| by_md(n)).filter_map(date).collect();
        if r.by_day.is_empty() {
            days
        } else {
            days.into_iter().filter(|d| r.by_day.iter().any(|(_, w)| *w == d.weekday())).collect()
        }
    } else if !r.by_day.is_empty() {
        let mut v = vec![];
        for &(n, wd) in &r.by_day {
            let all: Vec<NaiveDate> = (1..=len).filter_map(date).filter(|d| d.weekday() == wd).collect();
            if n == 0 {
                v.extend(all);
            } else if n > 0 {
                v.extend(all.get(n as usize - 1).copied());
            } else {
                v.extend(all.len().checked_sub((-n) as usize).and_then(|i| all.get(i)).copied());
            }
        }
        v
    } else {
        // a month without that day (the 31st in June) is passed over, as RFC 5545 says
        date(default_day).into_iter().collect()
    };
    out.sort();
    out.dedup();
    out
}

/// The dates of the k-th period after the start's (k counted in INTERVALs), in order.
fn period(start: NaiveDate, r: &Rule, k: i64) -> Vec<NaiveDate> {
    let step = r.interval.max(1) as i64 * k;
    let in_months = |d: &NaiveDate| r.by_month.is_empty() || r.by_month.contains(&d.month());
    let mut v: Vec<NaiveDate> = match r.freq {
        Freq::Daily => {
            let d = start + Duration::days(step);
            let ok = (r.by_day.is_empty() || r.by_day.iter().any(|(_, w)| *w == d.weekday()))
                && (r.by_month_day.is_empty() || {
                    let len = days_in_month(d.year(), d.month()) as i32;
                    r.by_month_day.iter().any(|&n| (if n > 0 { n } else { len + 1 + n }) == d.day() as i32)
                });
            if ok { vec![d] } else { vec![] }
        }
        Freq::Weekly => {
            let monday = start - Duration::days(start.weekday().num_days_from_monday() as i64) + Duration::weeks(step);
            let days: Vec<Weekday> = if r.by_day.is_empty() { vec![start.weekday()] } else { r.by_day.iter().map(|(_, w)| *w).collect() };
            let mut v: Vec<NaiveDate> = days.iter().map(|w| monday + Duration::days(w.num_days_from_monday() as i64)).collect();
            v.sort();
            v.dedup();
            v
        }
        Freq::Monthly => {
            let (y, m) = add_months(start.year(), start.month(), step);
            month_days(y, m, r, start.day())
        }
        Freq::Yearly => {
            let y = start.year() + step as i32;
            let months: Vec<u32> = if r.by_month.is_empty() { vec![start.month()] } else { r.by_month.clone() };
            let mut v = vec![];
            for m in months {
                v.extend(month_days(y, m, r, start.day()));
            }
            v
        }
    };
    v.retain(in_months);
    v.sort();
    v
}

/// The periods that can be skipped before `from` (only without COUNT, which needs every one counted).
fn skip_to(start: NaiveDate, r: &Rule, from: NaiveDate) -> i64 {
    if r.count.is_some() || from <= start {
        return 0;
    }
    let iv = r.interval.max(1) as i64;
    let n = match r.freq {
        Freq::Daily => (from - start).num_days(),
        Freq::Weekly => (from - start).num_days() / 7,
        Freq::Monthly => (from.year() as i64 - start.year() as i64) * 12 + from.month() as i64 - start.month() as i64,
        Freq::Yearly => from.year() as i64 - start.year() as i64,
    };
    (n / iv - 1).max(0)
}

/// The starts of a repeating thing from `start`, those in `from..=to` not in `except`, at most `limit`.
pub fn expand(start: NaiveDateTime, r: &Rule, from: NaiveDateTime, to: NaiveDateTime, except: &[NaiveDateTime], limit: usize) -> Vec<NaiveDateTime> {
    let mut out = vec![];
    let time = start.time();
    let mut n = 0u32;
    let mut k = skip_to(start.date(), r, from.date());
    // a rule that never matches (BYMONTHDAY=31 with BYMONTH=2) must not loop for ever
    let mut empty = 0;
    while empty < 2000 && out.len() < limit {
        let days = period(start.date(), r, k);
        k += 1;
        if days.is_empty() {
            empty += 1;
            continue;
        }
        empty = 0;
        for d in days {
            let t = d.and_time(time);
            if t < start {
                continue;
            }
            if r.count.is_some_and(|c| n >= c) || r.until.is_some_and(|u| t > u) || t > to {
                return out;
            }
            n += 1;
            if t >= from && !except.contains(&t) {
                out.push(t);
                if out.len() >= limit {
                    return out;
                }
            }
        }
    }
    out
}

/// How many times the rule fires before `occ` (for splitting a series in two).
pub fn count_before(start: NaiveDateTime, r: &Rule, occ: NaiveDateTime) -> u32 {
    let mut c = 0;
    for t in expand(start, r, start, occ, &[], 100_000) {
        if t < occ {
            c += 1;
        }
    }
    c
}

/// "This one and the ones after": the old series ends before `occ`, the new one starts there with what is left.
pub fn split(start: NaiveDateTime, r: &Rule, occ: NaiveDateTime) -> (Rule, Rule) {
    let mut before = r.clone();
    let mut after = r.clone();
    if let Some(c) = r.count {
        let n = count_before(start, r, occ);
        before.count = Some(n);
        after.count = Some(c.saturating_sub(n).max(1));
    } else {
        before.until = Some(occ - Duration::seconds(1));
    }
    (before, after)
}

/// "Every N days after it was done": the next time counts from the day of the tick, not from the plan.
pub fn after_done(done_day: NaiveDate, days: u32, time: Option<NaiveTime>) -> NaiveDateTime {
    (done_day + Duration::days(days as i64)).and_time(time.unwrap_or(NaiveTime::MIN))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dt(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").unwrap()
    }
    fn all(start: &str, rule: &str, to: &str) -> Vec<String> {
        let r = Rule::parse(rule).unwrap();
        expand(dt(start), &r, dt(start), dt(to), &[], 1000).iter().map(|t| t.format("%Y-%m-%dT%H:%M").to_string()).collect()
    }

    #[test]
    fn parses_and_writes_back() {
        for s in ["FREQ=WEEKLY;BYDAY=MO,WE,FR", "FREQ=MONTHLY;BYDAY=-1FR", "FREQ=DAILY;INTERVAL=4;COUNT=10", "FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=3", "FREQ=MONTHLY;BYMONTHDAY=-1;UNTIL=20271231T235959;WKST=MO"] {
            assert_eq!(Rule::parse(s).unwrap().to_rrule(), s);
        }
        assert!(Rule::parse("FREQ=HOURLY").is_err());
        assert!(Rule::parse("INTERVAL=2").is_err());
        assert_eq!(Rule::parse("RRULE:FREQ=DAILY;UNTIL=20270105").unwrap().until, Some(dt("2027-01-05T23:59") + Duration::seconds(59)));
    }

    #[test]
    fn every_n_days_and_weekdays() {
        assert_eq!(all("2026-12-17T07:00", "FREQ=DAILY;INTERVAL=3", "2026-12-26T00:00"), ["2026-12-17T07:00", "2026-12-20T07:00", "2026-12-23T07:00"]);
        // Mon, Wed, Fri from a Thursday
        assert_eq!(all("2026-12-17T07:00", "FREQ=WEEKLY;BYDAY=MO,WE,FR", "2026-12-24T00:00"), ["2026-12-18T07:00", "2026-12-21T07:00", "2026-12-23T07:00"]);
        // every other week, from the start's weekday
        assert_eq!(all("2026-12-17T10:00", "FREQ=WEEKLY;INTERVAL=2;COUNT=3", "2027-12-31T00:00"), ["2026-12-17T10:00", "2026-12-31T10:00", "2027-01-14T10:00"]);
    }

    #[test]
    fn last_friday_for_a_year() {
        let got = all("2027-01-01T18:00", "FREQ=MONTHLY;BYDAY=-1FR", "2027-12-31T23:59");
        let want = ["2027-01-29", "2027-02-26", "2027-03-26", "2027-04-30", "2027-05-28", "2027-06-25", "2027-07-30", "2027-08-27", "2027-09-24", "2027-10-29", "2027-11-26", "2027-12-31"];
        assert_eq!(got, want.iter().map(|d| format!("{d}T18:00")).collect::<Vec<_>>());
        // months with five Fridays (January, April, July, October and December 2027) get the fifth one
        for d in ["2027-01-29", "2027-04-30", "2027-07-30", "2027-10-29", "2027-12-31"] {
            let d = NaiveDate::parse_from_str(d, "%Y-%m-%d").unwrap();
            assert!(d.day() > 28);
        }
        // the second Tuesday
        assert_eq!(all("2027-01-01T09:00", "FREQ=MONTHLY;BYDAY=2TU;COUNT=2", "2027-12-31T00:00"), ["2027-01-12T09:00", "2027-02-09T09:00"]);
    }

    #[test]
    fn month_days_and_years() {
        // the 31st skips the months without one; the last day of the month does not
        assert_eq!(all("2027-01-31T12:00", "FREQ=MONTHLY", "2027-05-31T23:00"), ["2027-01-31T12:00", "2027-03-31T12:00", "2027-05-31T12:00"]);
        assert_eq!(all("2027-01-31T12:00", "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3", "2028-01-01T00:00"), ["2027-01-31T12:00", "2027-02-28T12:00", "2027-03-31T12:00"]);
        // February 29th only in leap years
        assert_eq!(all("2028-02-29T00:00", "FREQ=YEARLY", "2036-03-01T00:00"), ["2028-02-29T00:00", "2032-02-29T00:00", "2036-02-29T00:00"]);
        // across the end of the year
        assert_eq!(all("2026-12-30T08:00", "FREQ=DAILY;COUNT=4", "2027-12-31T00:00"), ["2026-12-30T08:00", "2026-12-31T08:00", "2027-01-01T08:00", "2027-01-02T08:00"]);
    }

    #[test]
    fn exceptions_count_and_until() {
        let r = Rule::parse("FREQ=DAILY;COUNT=4").unwrap();
        // an exception still uses up one of the COUNT
        let got = expand(dt("2027-01-01T07:00"), &r, dt("2027-01-01T00:00"), dt("2027-02-01T00:00"), &[dt("2027-01-02T07:00")], 100);
        assert_eq!(got, [dt("2027-01-01T07:00"), dt("2027-01-03T07:00"), dt("2027-01-04T07:00")]);
        let u = Rule::parse("FREQ=WEEKLY;UNTIL=20270115T070000").unwrap();
        assert_eq!(expand(dt("2027-01-01T07:00"), &u, dt("2027-01-01T00:00"), dt("2028-01-01T00:00"), &[], 100).len(), 3);
        // a window far after the start, with nothing counted, is reached without walking every day
        let d = Rule::parse("FREQ=DAILY").unwrap();
        assert_eq!(expand(dt("2000-01-01T07:00"), &d, dt("2030-06-01T00:00"), dt("2030-06-02T23:00"), &[], 100), [dt("2030-06-01T07:00"), dt("2030-06-02T07:00")]);
        // a rule that never fires ends
        let never = Rule::parse("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30").unwrap();
        assert!(expand(dt("2027-01-01T00:00"), &never, dt("2027-01-01T00:00"), dt("2099-01-01T00:00"), &[], 10).is_empty());
    }

    #[test]
    fn splitting_a_series() {
        let r = Rule::parse("FREQ=DAILY;COUNT=10").unwrap();
        let (a, b) = split(dt("2027-01-01T07:00"), &r, dt("2027-01-04T07:00"));
        assert_eq!((a.count, b.count), (Some(3), Some(7)));
        let r = Rule::parse("FREQ=DAILY").unwrap();
        let (a, _) = split(dt("2027-01-01T07:00"), &r, dt("2027-01-04T07:00"));
        assert_eq!(expand(dt("2027-01-01T07:00"), &a, dt("2027-01-01T00:00"), dt("2027-02-01T00:00"), &[], 100).len(), 3);
    }

    #[test]
    fn after_it_was_done() {
        // every 4 days after done: ticked on the 10th, next on the 14th, whatever the plan said
        let d = NaiveDate::from_ymd_opt(2027, 1, 10).unwrap();
        assert_eq!(after_done(d, 4, NaiveTime::from_hms_opt(9, 0, 0)), dt("2027-01-14T09:00"));
        assert_eq!(after_done(d, 4, None), dt("2027-01-14T00:00"));
    }

    #[test]
    fn same_wall_time_across_clock_changes() {
        // Europe's 2027 changes are on March 28th and October 31st: the stored time does not move
        let got = all("2027-03-26T07:00", "FREQ=DAILY", "2027-03-30T08:00");
        assert_eq!(got, ["2027-03-26T07:00", "2027-03-27T07:00", "2027-03-28T07:00", "2027-03-29T07:00", "2027-03-30T07:00"]);
        let got = all("2027-10-30T07:00", "FREQ=DAILY;COUNT=3", "2027-12-01T00:00");
        assert_eq!(got, ["2027-10-30T07:00", "2027-10-31T07:00", "2027-11-01T07:00"]);
    }
}
