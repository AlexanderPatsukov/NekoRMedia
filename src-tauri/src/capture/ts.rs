//! A minimal MPEG transport stream writer: one video stream (H.264 or HEVC, Annex B) with its own times, as the
//! graphics card's encoder hands it to the run's ffmpeg (which only puts it into the file or sends it on, next to the
//! sound). Every keyframe comes after the stream's tables, so ffmpeg may join anywhere.

/// How the graphics card encodes the run's picture (as `video_codec_args` reads the run's settings for ffmpeg).
#[derive(Clone, Debug, PartialEq)]
pub struct EncSpec {
    pub hevc: bool,
    pub fps: u32,
    /// constant quality (the encoder's QP), for a recording
    pub quality: u32,
    /// a constant bitrate (kbit/s) instead, for streaming
    pub cbr: Option<u32>,
    /// 0 fastest … 100 best
    pub effort: u32,
    pub bframes: u32,
}

/// The time (µs) a picture made at `raw` is shown at, after one shown at `prev`: on the beat of `period` (a whole
/// number of periods later: Windows wakes the canvas's thread on its 15.6 ms tick, so the pictures are made a little
/// early or late), unless it is further off the beat than half a period (then as it came, never before the last one).
pub fn beat(raw: i64, prev: Option<i64>, period: i64) -> i64 {
    let Some(p) = prev else { return raw };
    let k = (((raw - p) as f64) / period as f64).round().max(1.0) as i64;
    let t = p + k * period;
    if (raw - t).abs() <= period / 2 {
        t
    } else {
        raw.max(p + 1)
    }
}

/// The video's packet id, the programme table's.
const VIDEO: u16 = 0x100;
const PMT: u16 = 0x1000;

/// How far ahead (µs) of the run's clock the stream's times are (a picture's decoding time comes before the time it
/// is shown, which may be the run's very start); ffmpeg reads the stream this much earlier (`-itsoffset -1`).
pub const LEAD: i64 = 1_000_000;

/// A 90 kHz clock's ticks from µs.
pub fn ticks(us: i64) -> u64 {
    (us.max(0) as u64 * 9 / 100) & ((1 << 33) - 1)
}

pub struct Ts {
    hevc: bool,
    /// continuity counters: the tables', the programme's, the video's
    cc: [u8; 3],
}

impl Ts {
    pub fn new(hevc: bool) -> Ts {
        Ts { hevc, cc: [0; 3] }
    }

    /// One picture (`data`, Annex B) shown at `pts` and decoded at `dts` (90 kHz ticks) onto `out`.
    pub fn picture(&mut self, out: &mut Vec<u8>, data: &[u8], pts: u64, dts: u64, key: bool) {
        if key {
            self.tables(out);
        }
        let both = pts != dts;
        let mut pes = Vec::with_capacity(data.len() + 19);
        pes.extend_from_slice(&[0, 0, 1, 0xE0, 0, 0, 0x80, if both { 0xC0 } else { 0x80 }, if both { 10 } else { 5 }]);
        stamp(&mut pes, if both { 3 } else { 2 }, pts);
        if both {
            stamp(&mut pes, 1, dts);
        }
        pes.extend_from_slice(data);
        let mut at = 0;
        let mut first = true;
        while at < pes.len() {
            // the first packet carries the clock (and says a keyframe starts there)
            let mut af: Option<Vec<u8>> = None;
            if first {
                let pcr = dts.saturating_sub(9000);
                let mut f = vec![0x10 | if key { 0x40 } else { 0 }];
                f.extend_from_slice(&[(pcr >> 25) as u8, (pcr >> 17) as u8, (pcr >> 9) as u8, (pcr >> 1) as u8, ((pcr & 1) << 7) as u8 | 0x7E, 0]);
                af = Some(f);
            }
            let room = 184 - af.as_ref().map_or(0, |f| f.len() + 1);
            let left = pes.len() - at;
            if left < room {
                // the last packet: filled up with stuffing in its adaptation field
                let stuff = room - left;
                match &mut af {
                    Some(f) => f.extend(std::iter::repeat_n(0xFF, stuff)),
                    None if stuff == 1 => af = Some(Vec::new()),
                    None => {
                        let mut f = vec![0];
                        f.extend(std::iter::repeat_n(0xFF, stuff - 2));
                        af = Some(f);
                    }
                }
            }
            let take = (184 - af.as_ref().map_or(0, |f| f.len() + 1)).min(left);
            let cc = self.next(2);
            out.extend_from_slice(&[0x47, (first as u8) << 6 | (VIDEO >> 8) as u8, VIDEO as u8, if af.is_some() { 0x30 } else { 0x10 } | cc]);
            if let Some(f) = &af {
                out.push(f.len() as u8);
                out.extend_from_slice(f);
            }
            out.extend_from_slice(&pes[at..at + take]);
            at += take;
            first = false;
        }
    }

    fn next(&mut self, i: usize) -> u8 {
        let c = self.cc[i];
        self.cc[i] = (c + 1) & 15;
        c
    }

    /// The programme association and map tables.
    fn tables(&mut self, out: &mut Vec<u8>) {
        let pat = [0x00, 0xB0, 13, 0x00, 0x01, 0xC1, 0, 0, 0x00, 0x01, 0xE0 | (PMT >> 8) as u8, PMT as u8];
        let pmt = [0x02, 0xB0, 18, 0x00, 0x01, 0xC1, 0, 0, 0xE0 | (VIDEO >> 8) as u8, VIDEO as u8, 0xF0, 0, if self.hevc { 0x24 } else { 0x1B }, 0xE0 | (VIDEO >> 8) as u8, VIDEO as u8, 0xF0, 0];
        for (pid, i, t) in [(0u16, 0usize, &pat[..]), (PMT, 1, &pmt[..])] {
            let cc = self.next(i);
            let start = out.len();
            out.extend_from_slice(&[0x47, 0x40 | (pid >> 8) as u8, pid as u8, 0x10 | cc, 0]);
            out.extend_from_slice(t);
            out.extend_from_slice(&crc32(t).to_be_bytes());
            out.resize(start + 188, 0xFF);
        }
    }
}

/// A PES time: its marker (`kind`, 4 bits) and 33 bits.
fn stamp(out: &mut Vec<u8>, kind: u8, t: u64) {
    out.extend_from_slice(&[kind << 4 | ((t >> 29) & 0x0E) as u8 | 1, (t >> 22) as u8, ((t >> 14) & 0xFE) as u8 | 1, (t >> 7) as u8, ((t << 1) & 0xFE) as u8 | 1]);
}

/// MPEG-2's CRC-32 (not reflected, no final xor).
fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c ^= (b as u32) << 24;
        for _ in 0..8 {
            c = if c & 0x8000_0000 != 0 { (c << 1) ^ 0x04C1_1DB7 } else { c << 1 };
        }
    }
    c
}

/// The decoding times of the pictures an encoder hands back (in the order it does), from the times they went in:
/// each `delay` pictures before the one that went in at its turn (with B-pictures the encoder hands a picture back
/// before those shown ahead of it, never more than `delay` ahead).
pub struct Dts {
    times: std::collections::VecDeque<i64>,
    period: i64,
    delay: i64,
}

impl Dts {
    pub fn new(period_us: i64, delay: u32) -> Dts {
        Dts { times: Default::default(), period: period_us, delay: delay as i64 }
    }
    /// A picture went in at `t`.
    pub fn input(&mut self, t: i64) {
        self.times.push_back(t);
    }
    /// The next picture out: its decoding time (never after `pts`).
    pub fn output(&mut self, pts: i64) -> i64 {
        let t = self.times.pop_front().unwrap_or(pts);
        (t - self.delay * self.period).min(pts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packets_are_whole_and_numbered() {
        let mut ts = Ts::new(false);
        let mut out = Vec::new();
        for (n, len) in [1usize, 183, 184, 500, 10_000].iter().enumerate() {
            let data = vec![0xAB; *len];
            ts.picture(&mut out, &data, 90_000 + n as u64 * 1500, 87_000 + n as u64 * 1500, n == 0);
        }
        assert_eq!(out.len() % 188, 0);
        let mut cc: Option<u8> = None;
        let mut payload = 0usize;
        for p in out.chunks(188) {
            assert_eq!(p[0], 0x47);
            let pid = ((p[1] as u16 & 0x1F) << 8) | p[2] as u16;
            if pid != VIDEO {
                continue;
            }
            let c = p[3] & 15;
            if let Some(prev) = cc {
                assert_eq!(c, (prev + 1) & 15);
            }
            cc = Some(c);
            let af = if p[3] & 0x20 != 0 { 1 + p[4] as usize } else { 0 };
            payload += 184 - af;
        }
        // every picture's bytes with its header (19 bytes with both times)
        assert_eq!(payload, [1, 183, 184, 500, 10_000].iter().map(|l| l + 19).sum::<usize>());
    }

    #[test]
    fn tables_check_out() {
        // the programme association table of one programme, as any muxer writes it
        assert_eq!(crc32(&[0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xF0, 0x00]), 0x2AB104B2);
        // a time read back as a demuxer reads it
        let mut t = Vec::new();
        stamp(&mut t, 2, 0x1_2345_6789);
        let back = ((t[0] as u64 >> 1) & 7) << 30 | (t[1] as u64) << 22 | (t[2] as u64 >> 1) << 15 | (t[3] as u64) << 7 | t[4] as u64 >> 1;
        assert_eq!((t[0] >> 4, back, t[0] & 1, t[2] & 1, t[4] & 1), (2, 0x1_2345_6789, 1, 1, 1));
        assert_eq!(ticks(1_000_000), 90_000);
    }

    #[test]
    fn pictures_keep_the_beat() {
        // made 4 ms early, 6 ms late, one skipped, then a stall of a second
        let mut prev = None;
        let mut out = Vec::new();
        for raw in [1000, 17_000 - 4000, 34_000 + 6000, 67_000, 1_100_000, 1_116_000] {
            let t = beat(raw, prev, 16_667);
            prev = Some(t);
            out.push(t);
        }
        // (after the stall still on the beat: a whole number of periods on)
        assert_eq!(out, vec![1000, 17_667, 34_334, 67_668, 1_101_022, 1_117_689]);
    }

    #[test]
    fn decoding_times_lead() {
        // I0 P3 B1 B2 out of an encoder with two B-pictures, a picture every 10
        let mut d = Dts::new(10, 2);
        for t in [0, 10, 20, 30] {
            d.input(t);
        }
        let out: Vec<i64> = [0, 30, 10, 20].iter().map(|&p| d.output(p)).collect();
        assert_eq!(out, vec![-20, -10, 0, 10]);
        assert!(out.windows(2).all(|w| w[0] < w[1]));
    }
}
