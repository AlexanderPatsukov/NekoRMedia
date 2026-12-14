//! The VTuber avatar's frames for the Record tab, from the webview over a local WebSocket.
//!
//! They used to come through `invoke` (Tauri's IPC): a whole RGBA picture each time (3.6 MB at 1280×720, up to 60 a
//! second). On Windows each such body goes from the webview to the app through WebView2's request stream, slowly; one
//! at a time, the avatar reached the recording at a fraction of the rate it was drawn, and the webview, kept busy with
//! it, drew the model itself in jerks. A WebSocket on 127.0.0.1 takes them as fast as they come.
//!
//! Only the webview knows the address: a random port and a random key in the path, asked for with
//! `capture_avatar_socket`. Each binary message is the RGBA picture (straight alpha) with 16 bytes after it: its width,
//! its height and its flags (three u32, little-endian; flag 1: its rows come bottom first, as WebGL reads them back),
//! then the background it goes over (red, green, blue, and 255; 0 there: transparent). A width of 0 forgets the frame.
//!
//! A 3D avatar is not sent as pictures: on the path `/avatar3d` come its model and poses instead (see `capture::pose`),
//! drawn by the app on the graphics card; the model is forgotten when that socket closes.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::OnceLock;

use base64::Engine as _;

/// The largest message taken: a 4096×4096 RGBA picture and what comes after it.
const MAX_MESSAGE: usize = 4096 * 4096 * 4 + TRAILER;

/// The largest message taken on `/avatar3d` (a mesh with its morph targets).
const MAX_POSE_MESSAGE: usize = 1 << 29;

/// The bytes after a picture: width, height, flags, background.
const TRAILER: usize = 16;

/// Where the webview sends the avatar's frames: the port and the key (started the first time it is asked for).
pub fn address() -> Result<(u16, String), String> {
    static ADDR: OnceLock<Result<(u16, String), String>> = OnceLock::new();
    ADDR.get_or_init(|| {
        let l = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let port = l.local_addr().map_err(|e| e.to_string())?.port();
        let key = random_key();
        let k = key.clone();
        std::thread::Builder::new()
            .name("avatar-socket".into())
            .spawn(move || {
                for s in l.incoming().flatten() {
                    let k = k.clone();
                    let _ = std::thread::Builder::new().name("avatar-socket-conn".into()).spawn(move || {
                        let _ = s.set_nodelay(true);
                        let posed = std::cell::Cell::new(false);
                        let _ = serve(
                            s,
                            &k,
                            |w, h, px| {
                                if w == 0 {
                                    crate::capture::clear_avatar_frame();
                                } else {
                                    let _ = crate::capture::set_avatar_frame(w, h, px);
                                }
                            },
                            |m| {
                                posed.set(true);
                                crate::capture::pose::take(m);
                            },
                        );
                        if posed.get() {
                            crate::capture::pose::clear();
                        }
                    });
                }
            })
            .map_err(|e| e.to_string())?;
        Ok((port, key))
    })
    .clone()
}

/// 32 hex digits no other program can guess (the standard library's hasher keys are random for each program run).
fn random_key() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    for i in 0..2u64 {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

/// One connection: the WebSocket handshake (refused without `key` in the path), then each picture to `frame` (width,
/// height, RGBA) until it closes; on `/avatar3d` each message to `pose` instead.
fn serve(s: TcpStream, key: &str, mut frame: impl FnMut(u32, u32, Vec<u8>), mut pose: impl FnMut(&[u8])) -> std::io::Result<()> {
    let mut r = BufReader::new(s.try_clone()?);
    let mut w = s;
    // the request: its first line and the headers, a few kB at most
    let mut line = String::new();
    let mut seen = 0usize;
    let mut path_ok = false;
    let mut posed = false;
    let mut ws_key = None;
    loop {
        line.clear();
        let n = r.read_line(&mut line)?;
        seen += n;
        if n == 0 || seen > 16 * 1024 {
            return Ok(());
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some(rest) = l.strip_prefix("GET ") {
            let path = rest.split(' ').next().unwrap_or("");
            path_ok = path.split_once('?').is_some_and(|(p, q)| (p == "/avatar" || p == "/avatar3d") && q.split('&').any(|kv| kv == format!("t={key}")));
            posed = path.starts_with("/avatar3d?");
        } else if let Some((name, value)) = l.split_once(':') {
            if name.trim().eq_ignore_ascii_case("sec-websocket-key") {
                ws_key = Some(value.trim().to_string());
            }
        }
    }
    let Some(ws_key) = ws_key.filter(|_| path_ok) else {
        w.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
        return Ok(());
    };
    w.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", accept_key(&ws_key)).as_bytes())?;

    // the messages: binary ones are pictures (a message in several parts is put together first)
    let mut msg: Vec<u8> = Vec::new();
    let mut msg_op = 0u8;
    loop {
        let mut h = [0u8; 2];
        r.read_exact(&mut h)?;
        let fin = h[0] & 0x80 != 0;
        let op = h[0] & 0x0f;
        let masked = h[1] & 0x80 != 0;
        let len = match h[1] & 0x7f {
            126 => {
                let mut b = [0u8; 2];
                r.read_exact(&mut b)?;
                u16::from_be_bytes(b) as usize
            }
            127 => {
                let mut b = [0u8; 8];
                r.read_exact(&mut b)?;
                usize::try_from(u64::from_be_bytes(b)).unwrap_or(usize::MAX)
            }
            n => n as usize,
        };
        // a model's mesh with all its face's morph targets can be larger than a picture
        let max = if posed { MAX_POSE_MESSAGE } else { MAX_MESSAGE };
        if len > max || msg.len() + len > max {
            return close(&mut w, 1009);
        }
        let mut mask = [0u8; 4];
        if masked {
            r.read_exact(&mut mask)?;
        }
        let at = if op >= 8 { 0 } else { msg.len() };
        let mut ctl = Vec::new();
        let buf = if op >= 8 { &mut ctl } else { &mut msg };
        buf.resize(at + len, 0);
        r.read_exact(&mut buf[at..])?;
        if masked {
            unmask(&mut buf[at..], mask);
        }
        match op {
            // close: said back, then done
            8 => return close(&mut w, 1000),
            // ping: pong
            9 => {
                let mut f = vec![0x8a, ctl.len() as u8];
                f.extend_from_slice(&ctl);
                w.write_all(&f)?;
                continue;
            }
            10 => continue,
            0 => {}
            o => msg_op = o,
        }
        if !fin {
            continue;
        }
        let m = std::mem::take(&mut msg);
        if msg_op == 2 && posed {
            pose(&m);
        } else if msg_op == 2 {
            if let Some((fw, fh, px)) = picture(m) {
                frame(fw, fh, px);
            }
        }
    }
}

/// A message's picture (width, height, RGBA top row first, over its background), or None when it does not add up.
fn picture(mut m: Vec<u8>) -> Option<(u32, u32, Vec<u8>)> {
    if m.len() < TRAILER {
        return None;
    }
    let n = m.len() - TRAILER;
    let u = |i: usize| u32::from_le_bytes([m[n + i], m[n + i + 1], m[n + i + 2], m[n + i + 3]]);
    let (w, h, flags) = (u(0), u(4), u(8));
    let bg = [m[n + 12], m[n + 13], m[n + 14], m[n + 15]];
    m.truncate(n);
    if w == 0 {
        return Some((0, 0, Vec::new()));
    }
    if n != w as usize * h as usize * 4 {
        return None;
    }
    if flags & 1 != 0 {
        flip_rows(&mut m, w as usize * 4);
    }
    if bg[3] != 0 {
        over(&mut m, [bg[0], bg[1], bg[2]]);
    }
    Some((w, h, m))
}

/// The rows the other way up (`row` bytes each).
fn flip_rows(px: &mut [u8], row: usize) {
    let h = px.len() / row;
    for y in 0..h / 2 {
        let (a, b) = px.split_at_mut((h - 1 - y) * row);
        a[y * row..(y + 1) * row].swap_with_slice(&mut b[..row]);
    }
}

/// Straight-alpha RGBA over a solid colour: opaque.
fn over(px: &mut [u8], bg: [u8; 3]) {
    for p in px.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a == 255 {
            continue;
        }
        for c in 0..3 {
            p[c] = ((p[c] as u32 * a + bg[c] as u32 * (255 - a) + 127) / 255) as u8;
        }
        p[3] = 255;
    }
}

fn close(w: &mut TcpStream, code: u16) -> std::io::Result<()> {
    let c = code.to_be_bytes();
    let _ = w.write_all(&[0x88, 2, c[0], c[1]]);
    Ok(())
}

/// A client's bytes come masked: each one XORed with the key's byte at its place.
fn unmask(b: &mut [u8], mask: [u8; 4]) {
    let m = u32::from_ne_bytes(mask);
    let mut c = b.chunks_exact_mut(4);
    for q in &mut c {
        let v = u32::from_ne_bytes([q[0], q[1], q[2], q[3]]) ^ m;
        q.copy_from_slice(&v.to_ne_bytes());
    }
    for (i, x) in c.into_remainder().iter_mut().enumerate() {
        *x ^= mask[i];
    }
}

/// The handshake's answer to the client's key (RFC 6455: base64 of the SHA-1 of the key and a fixed GUID).
fn accept_key(key: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(sha1(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes()))
}

/// SHA-1 (only for the handshake above, as the protocol asks; nothing secret depends on it).
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut m = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    m.push(0x80);
    while m.len() % 64 != 56 {
        m.push(0);
    }
    m.extend_from_slice(&bits.to_be_bytes());
    for block in m.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn handshake_key_is_the_rfcs() {
        // RFC 6455, section 1.3
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        assert_eq!(sha1(b"abc").iter().map(|b| format!("{b:02x}")).collect::<String>(), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    /// A client's masked frame of `op` with `body` (the length in the form its size needs).
    fn client_frame(op: u8, fin: bool, body: &[u8]) -> Vec<u8> {
        let mask = [0x12u8, 0x34, 0x56, 0x78];
        let mut f = vec![(if fin { 0x80 } else { 0 }) | op];
        match body.len() {
            n if n < 126 => f.push(0x80 | n as u8),
            n if n < 65536 => {
                f.push(0x80 | 126);
                f.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                f.push(0x80 | 127);
                f.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        f.extend_from_slice(&mask);
        f.extend(body.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        f
    }

    fn pic(w: u32, h: u32, v: u8) -> Vec<u8> {
        let mut m = vec![v; (w * h * 4) as usize];
        m.extend_from_slice(&w.to_le_bytes());
        m.extend_from_slice(&h.to_le_bytes());
        m.extend_from_slice(&[0; 8]);
        m
    }

    /// Rows bottom first come out top first; a background makes it opaque; a size that does not add up is dropped.
    #[test]
    fn flipped_and_over_a_background() {
        // 1×2: the bottom row red and opaque, the top one blue at half
        let mut m = vec![255, 0, 0, 255, 0, 0, 255, 128];
        m.extend_from_slice(&1u32.to_le_bytes());
        m.extend_from_slice(&2u32.to_le_bytes());
        m.extend_from_slice(&1u32.to_le_bytes());
        m.extend_from_slice(&[0, 255, 0, 255]);
        let (w, h, px) = picture(m).unwrap();
        assert_eq!((w, h), (1, 2));
        assert_eq!(px, vec![0, 127, 128, 255, 255, 0, 0, 255], "blue at half over green on top, red below");
        // as they come: no flip, no background
        let mut m = vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        m.extend_from_slice(&1u32.to_le_bytes());
        m.extend_from_slice(&3u32.to_le_bytes());
        m.extend_from_slice(&[0; 8]);
        assert_eq!(picture(m).unwrap().2, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        // three rows flipped: the middle one stays
        let mut px = vec![1, 1, 2, 2, 3, 3];
        flip_rows(&mut px, 2);
        assert_eq!(px, vec![3, 3, 2, 2, 1, 1]);
        let mut m = vec![0u8; 12];
        m.extend_from_slice(&2u32.to_le_bytes());
        m.extend_from_slice(&2u32.to_le_bytes());
        m.extend_from_slice(&[0; 8]);
        assert!(picture(m).is_none(), "2×2 needs 16 bytes");
    }

    /// A server on a port of its own sending what it gets to a channel.
    fn server(key: &'static str) -> (u16, mpsc::Receiver<(u32, u32, Vec<u8>)>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let tx = tx.clone();
                std::thread::spawn(move || serve(s, key, |w, h, px| tx.send((w, h, px)).unwrap(), |_| {}));
            }
        });
        (port, rx)
    }

    fn open(port: u16, path: &str) -> (TcpStream, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").unwrap();
        let mut r = BufReader::new(s.try_clone().unwrap());
        let mut head = String::new();
        loop {
            let mut l = String::new();
            if r.read_line(&mut l).unwrap() == 0 || l == "\r\n" {
                break;
            }
            head.push_str(&l);
        }
        (s, head)
    }

    #[test]
    fn pictures_come_through() {
        let (port, rx) = server("k123");
        let (mut s, head) = open(port, "/avatar?t=k123");
        assert!(head.starts_with("HTTP/1.1 101"), "{head}");
        assert!(head.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "{head}");
        // small, mid (16-bit length) and large (64-bit length) pictures, one in two parts, a ping between
        s.write_all(&client_frame(2, true, &pic(2, 1, 7))).unwrap();
        s.write_all(&client_frame(2, true, &pic(64, 32, 9))).unwrap();
        s.write_all(&client_frame(9, true, b"hi")).unwrap();
        let big = pic(200, 100, 3);
        s.write_all(&client_frame(2, false, &big[..1000])).unwrap();
        s.write_all(&client_frame(0, true, &big[1000..])).unwrap();
        s.write_all(&client_frame(2, true, &pic(0, 0, 0))).unwrap();
        let t = Duration::from_secs(5);
        assert_eq!(rx.recv_timeout(t).unwrap(), (2, 1, vec![7; 8]));
        assert_eq!(rx.recv_timeout(t).unwrap(), (64, 32, vec![9; 64 * 32 * 4]));
        assert_eq!(rx.recv_timeout(t).unwrap(), (200, 100, vec![3; 200 * 100 * 4]));
        assert_eq!(rx.recv_timeout(t).unwrap(), (0, 0, vec![]), "a width of 0: forget it");
        // the pong to the ping
        let mut p = [0u8; 4];
        s.read_exact(&mut p).unwrap();
        assert_eq!(p, [0x8a, 2, b'h', b'i']);
    }

    #[test]
    fn the_key_is_needed() {
        let (port, rx) = server("secret");
        for path in ["/avatar?t=wrong", "/avatar", "/other?t=secret"] {
            let (mut s, head) = open(port, path);
            assert!(head.starts_with("HTTP/1.1 403"), "{path}: {head}");
            let _ = s.write_all(&client_frame(2, true, &pic(2, 1, 7)));
        }
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err(), "nothing taken without the key");
    }
}
